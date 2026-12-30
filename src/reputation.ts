import { decodeExplorerListing, type ListingRow } from './explorer.js';
import {
  jobValueUsd,
  raterCredibility,
  reliabilityScore,
  scoreRatedJobs,
  solUsdPriceFromEnv,
  type BayesianScore,
  type RatedJobInput,
  type ReliabilityScore,
} from './scoring.js';
import type { IndexerStore } from './store.js';
import type { AgentRecord, TaskRecord } from './types.js';

/**
 * Assemble Phase 1 pair / operator reputation from the SQLite read model.
 * Pair identity is (agent PDA, AgentRegistration.authority). Scores never
 * invent on-chain fields: HireRating is the only 1-5 rating source today,
 * listing.category is the only category that is actually indexed on-chain,
 * and TaskJobSpec category tags are used only when a hash-matched spec
 * payload carried them at snapshot time.
 */

export type CategoryScoreView = {
  score: number | null;
  bayesianScore: number;
  status: 'rated' | 'unrated';
  display: string;
  sampleCount: number;
  distinctBuyers: number;
  weightedVolume: number;
};

export type PairScoreView = {
  status: 'rated' | 'unrated';
  score: number | null;
  bayesianScore: number;
  display: string;
  sampleCount: number;
  distinctBuyers: number;
  weightedVolume: number;
};

export type PairTrackRecord = {
  operatorAuthority: string;
  pairScore: PairScoreView;
  categoryScores: Record<string, CategoryScoreView>;
  reliability: ReliabilityScore;
  sampleCount: number;
  completedJobs: number;
};

export type OperatorSummary = {
  authority: string;
  agentCount: number;
  agents: Array<{
    pda: string;
    pairScore: PairScoreView;
    sampleCount: number;
    completedJobs: number;
    reliability: ReliabilityScore;
  }>;
  pairScore: PairScoreView;
  categoryScores: Record<string, CategoryScoreView>;
  reliability: ReliabilityScore;
  sampleCount: number;
  completedJobs: number;
};

export type QualificationCriteria = {
  minPairScore?: number;
  minCompletedJobs?: number;
  minReliability?: number;
  category?: string;
  minCategoryScore?: number;
  requireRated?: boolean;
};

export type QualificationResult = {
  eligible: boolean;
  reasons: string[];
  criteria: QualificationCriteria;
  trackRecord: PairTrackRecord;
};

function toPairScoreView(score: BayesianScore): PairScoreView {
  return {
    status: score.status,
    score: score.score,
    bayesianScore: score.bayesianScore,
    display: score.display,
    sampleCount: score.sampleCount,
    distinctBuyers: score.distinctBuyers,
    weightedVolume: score.weightedVolume,
  };
}

function toCategoryScoreView(score: BayesianScore): CategoryScoreView {
  return {
    score: score.score,
    bayesianScore: score.bayesianScore,
    status: score.status,
    display: score.display,
    sampleCount: score.sampleCount,
    distinctBuyers: score.distinctBuyers,
    weightedVolume: score.weightedVolume,
  };
}

function listingCategoryByPda(store: IndexerStore): Map<string, string> {
  const out = new Map<string, string>();
  for (const row of store.listListingRows()) {
    const decoded = decodeExplorerListing(row);
    const category = decoded?.decoded.category?.trim();
    if (decoded && category) {
      out.set(decoded.pda, category);
    }
  }
  return out;
}

function listingProviderByPda(store: IndexerStore): Map<string, string> {
  const out = new Map<string, string>();
  for (const row of store.listListingRows()) {
    const decoded = decodeExplorerListing(row);
    if (decoded?.decoded.provider) {
      out.set(decoded.pda, decoded.decoded.provider);
    }
  }
  return out;
}

function completedJobsForAgent(store: IndexerStore, agentPda: string): TaskRecord[] {
  const seen = new Set<string>();
  const jobs: TaskRecord[] = [];
  for (const task of store.listCompletedTasksForWorker(agentPda)) {
    if (!seen.has(task.pda)) {
      seen.add(task.pda);
      jobs.push(task);
    }
  }
  const providers = listingProviderByPda(store);
  for (const hire of store.listHireRecordRows()) {
    if (providers.get(hire.listing) !== agentPda) {
      continue;
    }
    const task = store.getTask(hire.task);
    if (task?.status === 'Completed' && !seen.has(task.pda)) {
      seen.add(task.pda);
      jobs.push(task);
    }
  }
  return jobs;
}

function buyerHistory(store: IndexerStore, buyer: string, solUsdPrice: number): {
  uniqueWorkers: number;
  completedSpendUsd: number;
  completedJobs: number;
} {
  const workers = new Set<string>();
  let completedSpendUsd = 0;
  let completedJobs = 0;
  for (const task of store.listCompletedTasksByCreator(buyer)) {
    completedJobs += 1;
    completedSpendUsd += jobValueUsd(task.rewardRaw, task.rewardMint, solUsdPrice);
    const worker = store.getCompletedWorker(task.pda);
    if (worker) {
      workers.add(worker);
    }
  }
  for (const rating of store.listHireRatings()) {
    if (rating.buyer !== buyer) {
      continue;
    }
    const worker =
      store.getCompletedWorker(rating.task) ??
      listingProviderByPda(store).get(rating.listing) ??
      null;
    if (worker) {
      workers.add(worker);
    }
  }
  return { uniqueWorkers: workers.size, completedSpendUsd, completedJobs };
}

function categoryForRating(
  store: IndexerStore,
  listingPda: string,
  taskPda: string,
  listingCategories: Map<string, string>,
): string | null {
  const listingCategory = listingCategories.get(listingPda);
  if (listingCategory) {
    return listingCategory;
  }
  const specCategories = store.getTaskSpecCategories(taskPda);
  return specCategories[0] ?? null;
}

function ratedJobsForAgents(
  store: IndexerStore,
  agents: AgentRecord[],
  nowUnix: number,
  solUsdPrice: number,
): RatedJobInput[] {
  const agentByPda = new Map(agents.map((agent) => [agent.pda, agent]));
  const listingCategories = listingCategoryByPda(store);
  const listingProviders = listingProviderByPda(store);
  const jobs: RatedJobInput[] = [];

  for (const rating of store.listHireRatings()) {
    const worker =
      store.getCompletedWorker(rating.task) ?? listingProviders.get(rating.listing) ?? null;
    if (!worker || !agentByPda.has(worker)) {
      continue;
    }
    const task = store.getTask(rating.task);
    const stats = store.getCreatorStats(rating.buyer);
    const history = buyerHistory(store, rating.buyer, solUsdPrice);
    const raterWeight = raterCredibility({
      uniqueWorkers: history.uniqueWorkers,
      completedSpendUsd: history.completedSpendUsd,
      completedJobs: history.completedJobs,
      rejections: stats?.rejections ?? 0,
      rejectionsContested: stats?.rejectionsContested ?? 0,
    });
    jobs.push({
      taskPda: rating.task,
      buyer: rating.buyer,
      worker,
      score: rating.score,
      valueUsd: task ? jobValueUsd(task.rewardRaw, task.rewardMint, solUsdPrice) : 5,
      ratedAt: rating.ratedAt || task?.completedAt || nowUnix,
      category: categoryForRating(store, rating.listing, rating.task, listingCategories),
      raterWeight,
    });
  }
  return jobs;
}

function categoryScoresFromJobs(jobs: RatedJobInput[], nowUnix: number): Record<string, CategoryScoreView> {
  const byCategory = new Map<string, RatedJobInput[]>();
  for (const job of jobs) {
    if (!job.category) {
      continue;
    }
    const list = byCategory.get(job.category) ?? [];
    list.push(job);
    byCategory.set(job.category, list);
  }
  const out: Record<string, CategoryScoreView> = {};
  for (const [category, categoryJobs] of [...byCategory.entries()].sort(([left], [right]) =>
    left.localeCompare(right),
  )) {
    out[category] = toCategoryScoreView(scoreRatedJobs(categoryJobs, nowUnix));
  }
  return out;
}

function reliabilityForAgents(store: IndexerStore, agents: AgentRecord[], completedJobs: number): ReliabilityScore {
  let disputesLost = 0;
  let claimsExpired = 0;
  let tasksRejected = 0;
  for (const agent of agents) {
    const stats = store.getAgentStats(agent.pda);
    disputesLost += stats?.disputesLost ?? 0;
    claimsExpired += stats?.claimsExpired ?? 0;
    tasksRejected += stats?.tasksRejected ?? 0;
  }
  return reliabilityScore({ completedJobs, disputesLost, claimsExpired, tasksRejected });
}

export function buildPairTrackRecord(
  store: IndexerStore,
  agent: AgentRecord,
  nowUnix: number = Math.floor(Date.now() / 1000),
  solUsdPrice: number = solUsdPriceFromEnv(),
): PairTrackRecord {
  const jobs = ratedJobsForAgents(store, [agent], nowUnix, solUsdPrice);
  const pair = scoreRatedJobs(jobs, nowUnix);
  const completed = completedJobsForAgent(store, agent.pda);
  const completedJobs = Math.max(completed.length, agent.tasksCompleted);
  return {
    operatorAuthority: agent.authority,
    pairScore: toPairScoreView(pair),
    categoryScores: categoryScoresFromJobs(jobs, nowUnix),
    reliability: reliabilityForAgents(store, [agent], completedJobs),
    sampleCount: pair.sampleCount,
    completedJobs,
  };
}

export function buildOperatorSummary(
  store: IndexerStore,
  authority: string,
  nowUnix: number = Math.floor(Date.now() / 1000),
  solUsdPrice: number = solUsdPriceFromEnv(),
): OperatorSummary | null {
  const agents = store.listAgentsByAuthority(authority);
  if (!agents.length) {
    return null;
  }
  const jobs = ratedJobsForAgents(store, agents, nowUnix, solUsdPrice);
  const pair = scoreRatedJobs(jobs, nowUnix);
  let completedJobs = 0;
  const agentViews = agents.map((agent) => {
    const record = buildPairTrackRecord(store, agent, nowUnix, solUsdPrice);
    completedJobs += record.completedJobs;
    return {
      pda: agent.pda,
      pairScore: record.pairScore,
      sampleCount: record.sampleCount,
      completedJobs: record.completedJobs,
      reliability: record.reliability,
    };
  });
  return {
    authority,
    agentCount: agents.length,
    agents: agentViews,
    pairScore: toPairScoreView(pair),
    categoryScores: categoryScoresFromJobs(jobs, nowUnix),
    reliability: reliabilityForAgents(store, agents, completedJobs),
    sampleCount: pair.sampleCount,
    completedJobs,
  };
}

export function evaluateQualifications(
  store: IndexerStore,
  agent: AgentRecord,
  criteria: QualificationCriteria,
  nowUnix: number = Math.floor(Date.now() / 1000),
  solUsdPrice: number = solUsdPriceFromEnv(),
): QualificationResult {
  const trackRecord = buildPairTrackRecord(store, agent, nowUnix, solUsdPrice);
  const reasons: string[] = [];

  if (criteria.requireRated && trackRecord.pairScore.status !== 'rated') {
    reasons.push(`pair is ${trackRecord.pairScore.display}`);
  }
  if (criteria.minCompletedJobs !== undefined && trackRecord.completedJobs < criteria.minCompletedJobs) {
    reasons.push(
      `completedJobs ${trackRecord.completedJobs} < minCompletedJobs ${criteria.minCompletedJobs}`,
    );
  }
  if (criteria.minReliability !== undefined && trackRecord.reliability.score < criteria.minReliability) {
    reasons.push(
      `reliability ${trackRecord.reliability.score} < minReliability ${criteria.minReliability}`,
    );
  }
  if (criteria.minPairScore !== undefined) {
    if (trackRecord.pairScore.status !== 'rated' || trackRecord.pairScore.score === null) {
      reasons.push(`pair score is ${trackRecord.pairScore.display}`);
    } else if (trackRecord.pairScore.score < criteria.minPairScore) {
      reasons.push(`pairScore ${trackRecord.pairScore.score} < minPairScore ${criteria.minPairScore}`);
    }
  }
  if (criteria.category && criteria.minCategoryScore !== undefined) {
    const category = trackRecord.categoryScores[criteria.category];
    if (!category || category.status !== 'rated' || category.score === null) {
      reasons.push(
        `category ${criteria.category} is ${category?.display ?? 'unrated 0/3'}`,
      );
    } else if (category.score < criteria.minCategoryScore) {
      reasons.push(
        `category ${criteria.category} score ${category.score} < minCategoryScore ${criteria.minCategoryScore}`,
      );
    }
  }

  return {
    eligible: reasons.length === 0,
    reasons,
    criteria,
    trackRecord,
  };
}

export function listingMeetsMinPairScore(
  store: IndexerStore,
  listing: ListingRow,
  minPairScore: number,
  nowUnix: number = Math.floor(Date.now() / 1000),
): boolean {
  const decoded = decodeExplorerListing(listing);
  if (!decoded) {
    return false;
  }
  const agent = store.getAgent(decoded.decoded.provider);
  if (!agent) {
    return false;
  }
  const record = buildPairTrackRecord(store, agent, nowUnix);
  return record.pairScore.status === 'rated' && (record.pairScore.score ?? 0) >= minPairScore;
}
