/**
 * Off-chain pair-reputation math for AgenC Phase 1
 * (tetsuo-ai/AgenC#1586). Pure functions: no I/O, no store access.
 *
 * Score_c = (C * m + sum_i(w_i * s_i)) / (C + sum_i(w_i))
 * w_i     = w_val(i) * w_time(i) * w_rater(i) * w_repeat(i)
 *
 * Priors and windows match the issue: m = 3.5, C = 5, V_0 = $5,
 * recency half-life 120 days, rater weight in [0.25, 1.0],
 * pair-repeat cap after 3 jobs / 30 days, min sample 3 ratings
 * from 2 distinct buyers.
 */

export const SCORE_PRIOR_MEAN = 3.5;
export const SCORE_PRIOR_WEIGHT = 5;
export const VALUE_REFERENCE_USD = 5;
export const RECENCY_HALF_LIFE_DAYS = 120;
export const MIN_RATED_JOBS = 3;
export const MIN_DISTINCT_BUYERS = 2;
export const RATER_WEIGHT_MIN = 0.25;
export const RATER_WEIGHT_MAX = 1;
export const PAIR_REPEAT_WINDOW_SECS = 30 * 24 * 60 * 60;
export const PAIR_REPEAT_FREE_JOBS = 3;
export const PAIR_REPEAT_DECAY = 0.25;
export const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
export const DEFAULT_SOL_USD_PRICE = 150;

export type RatedJobInput = {
  taskPda: string;
  buyer: string;
  worker: string;
  score: number;
  valueUsd: number;
  ratedAt: number;
  category: string | null;
  raterWeight: number;
};

export type WeightedRating = {
  score: number;
  weight: number;
  buyer: string;
  valueUsd: number;
  category: string | null;
};

export type BayesianScore = {
  bayesianScore: number;
  weightTotal: number;
  sampleCount: number;
  distinctBuyers: number;
  weightedVolume: number;
  qualified: boolean;
  display: string;
  score: number | null;
  status: 'rated' | 'unrated';
};

export type ReliabilityInput = {
  completedJobs: number;
  disputesLost: number;
  claimsExpired: number;
  tasksRejected: number;
};

export type ReliabilityScore = {
  score: number;
  completedJobs: number;
  disputesLost: number;
  claimsExpired: number;
  tasksRejected: number;
  disputeLossRate: number;
  expireRate: number;
  rejectRate: number;
};

export function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export function roundScore(value: number): number {
  return Math.round(value * 1000) / 1000;
}

/** Sub-linear job-value weight: ln(1 + V / V_0). */
export function valueWeight(valueUsd: number): number {
  const value = Number.isFinite(valueUsd) ? Math.max(0, valueUsd) : 0;
  return Math.log(1 + value / VALUE_REFERENCE_USD);
}

/** Exponential recency weight with a 120-day half-life. */
export function recencyWeight(ratedAt: number, nowUnix: number): number {
  if (!Number.isFinite(ratedAt) || ratedAt <= 0) {
    return 1;
  }
  const dtDays = Math.max(0, (nowUnix - ratedAt) / 86_400);
  return 2 ** (-dtDays / RECENCY_HALF_LIFE_DAYS);
}

/**
 * Buyer credibility in [0.25, 1.0] from unique workers hired, completed
 * spend, and the uncontested rejection rate.
 */
export function raterCredibility(params: {
  uniqueWorkers: number;
  completedSpendUsd: number;
  completedJobs: number;
  rejections: number;
  rejectionsContested: number;
}): number {
  const uniqueWorkers = Math.max(0, params.uniqueWorkers);
  const spend = Math.max(0, params.completedSpendUsd);
  const completedJobs = Math.max(0, params.completedJobs);
  const uncontested = Math.max(0, params.rejections - params.rejectionsContested);
  if (uniqueWorkers === 0 && completedJobs === 0 && spend === 0 && params.rejections === 0) {
    return RATER_WEIGHT_MIN;
  }
  const denom = Math.max(1, completedJobs + params.rejections);
  const uncontestedRate = uncontested / denom;

  const workerTerm = 0.25 * Math.min(1, uniqueWorkers / 4);
  const spendTerm = 0.25 * Math.min(1, spend / 50);
  const rejectTerm = 0.25 * (1 - Math.min(1, uncontestedRate));
  return clamp(RATER_WEIGHT_MIN + workerTerm + spendTerm + rejectTerm, RATER_WEIGHT_MIN, RATER_WEIGHT_MAX);
}

/**
 * Convert a settled reward into USD for value weighting.
 * SOL uses `solUsdPrice` (env `SOL_USD_PRICE`, default 150) because this
 * indexer has no price oracle. USDC uses 6-decimal base units. Unknown
 * mints return the $5 reference unit so they neither dominate nor vanish.
 */
export function jobValueUsd(
  rewardRaw: string,
  rewardMint: string | null,
  solUsdPrice: number = DEFAULT_SOL_USD_PRICE,
): number {
  let raw: bigint;
  try {
    raw = BigInt(rewardRaw);
  } catch {
    return VALUE_REFERENCE_USD;
  }
  if (raw < 0n) {
    return 0;
  }
  if (!rewardMint) {
    const sol = Number(raw) / 1e9;
    const price = Number.isFinite(solUsdPrice) && solUsdPrice > 0 ? solUsdPrice : DEFAULT_SOL_USD_PRICE;
    return sol * price;
  }
  if (rewardMint === USDC_MINT) {
    return Number(raw) / 1e6;
  }
  return VALUE_REFERENCE_USD;
}

/**
 * After 3 ratings from the same (buyer, worker) inside 30 days, later
 * ratings keep 0.25 of their weight. Jobs are processed oldest-first.
 */
export function pairRepeatMultiplier(
  priorSamePairInWindow: number,
): number {
  return priorSamePairInWindow >= PAIR_REPEAT_FREE_JOBS ? PAIR_REPEAT_DECAY : 1;
}

export function applyPairRepeatCaps(jobs: RatedJobInput[]): RatedJobInput[] {
  const ordered = [...jobs].sort((left, right) => {
    if (left.ratedAt !== right.ratedAt) {
      return left.ratedAt - right.ratedAt;
    }
    return left.taskPda.localeCompare(right.taskPda);
  });
  const history = new Map<string, number[]>();
  return ordered.map((job) => {
    const key = `${job.buyer}|${job.worker}`;
    const stamps = history.get(key) ?? [];
    const windowStart = job.ratedAt - PAIR_REPEAT_WINDOW_SECS;
    const inWindow = stamps.filter((stamp) => stamp >= windowStart).length;
    stamps.push(job.ratedAt);
    history.set(key, stamps);
    const multiplier = pairRepeatMultiplier(inWindow);
    return multiplier === 1 ? job : { ...job, raterWeight: job.raterWeight * multiplier };
  });
}

export function ratingWeight(job: RatedJobInput, nowUnix: number): number {
  return valueWeight(job.valueUsd) * recencyWeight(job.ratedAt, nowUnix) * job.raterWeight;
}

export function bayesianScore(jobs: WeightedRating[]): BayesianScore {
  let weightedSum = 0;
  let weightTotal = 0;
  let weightedVolume = 0;
  const buyers = new Set<string>();
  for (const job of jobs) {
    if (!Number.isFinite(job.score) || job.score < 1 || job.score > 5) {
      continue;
    }
    const weight = Number.isFinite(job.weight) ? Math.max(0, job.weight) : 0;
    weightedSum += weight * job.score;
    weightTotal += weight;
    weightedVolume += Math.max(0, job.valueUsd);
    if (job.buyer) {
      buyers.add(job.buyer);
    }
  }
  const sampleCount = jobs.filter((job) => job.score >= 1 && job.score <= 5).length;
  const distinctBuyers = buyers.size;
  const bayesian = (SCORE_PRIOR_WEIGHT * SCORE_PRIOR_MEAN + weightedSum) / (SCORE_PRIOR_WEIGHT + weightTotal);
  const qualified = sampleCount >= MIN_RATED_JOBS && distinctBuyers >= MIN_DISTINCT_BUYERS;
  return {
    bayesianScore: roundScore(bayesian),
    weightTotal: roundScore(weightTotal),
    sampleCount,
    distinctBuyers,
    weightedVolume: roundScore(weightedVolume),
    qualified,
    display: qualified ? roundScore(bayesian).toFixed(2) : `unrated ${Math.min(sampleCount, MIN_RATED_JOBS)}/${MIN_RATED_JOBS}`,
    score: qualified ? roundScore(bayesian) : null,
    status: qualified ? 'rated' : 'unrated',
  };
}

export function scoreRatedJobs(jobs: RatedJobInput[], nowUnix: number): BayesianScore {
  const capped = applyPairRepeatCaps(jobs);
  return bayesianScore(
    capped.map((job) => ({
      score: job.score,
      weight: ratingWeight(job, nowUnix),
      buyer: job.buyer,
      valueUsd: job.valueUsd,
      category: job.category,
    })),
  );
}

export function reliabilityScore(input: ReliabilityInput): ReliabilityScore {
  const completedJobs = Math.max(0, input.completedJobs);
  const disputesLost = Math.max(0, input.disputesLost);
  const claimsExpired = Math.max(0, input.claimsExpired);
  const tasksRejected = Math.max(0, input.tasksRejected);
  const disputeLossRate = disputesLost / Math.max(1, completedJobs + disputesLost);
  const expireRate = claimsExpired / Math.max(1, completedJobs + claimsExpired);
  const rejectRate = tasksRejected / Math.max(1, completedJobs + tasksRejected);
  const score = clamp(1 - 0.6 * disputeLossRate - 0.3 * expireRate - 0.1 * rejectRate, 0, 1);
  return {
    score: roundScore(score),
    completedJobs,
    disputesLost,
    claimsExpired,
    tasksRejected,
    disputeLossRate: roundScore(disputeLossRate),
    expireRate: roundScore(expireRate),
    rejectRate: roundScore(rejectRate),
  };
}

export function solUsdPriceFromEnv(raw: string | undefined = process.env.SOL_USD_PRICE): number {
  if (raw === undefined || raw.trim() === '') {
    return DEFAULT_SOL_USD_PRICE;
  }
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_SOL_USD_PRICE;
}
