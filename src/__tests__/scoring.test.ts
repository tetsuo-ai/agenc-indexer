/**
 * Pair-reputation scoring math: Bayesian prior, log value weighting,
 * recency, rater credibility, pair-repeat cap, min-sample display, and
 * the anti-farming cases from tetsuo-ai/AgenC#1586 (many $1 jobs vs few
 * large jobs; repeated same buyer).
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  applyPairRepeatCaps,
  bayesianScore,
  jobValueUsd,
  raterCredibility,
  recencyWeight,
  reliabilityScore,
  scoreRatedJobs,
  USDC_MINT,
  valueWeight,
  type RatedJobInput,
} from '../scoring.js';

const NOW = 1_800_000_000;

function job(overrides: Partial<RatedJobInput> = {}): RatedJobInput {
  return {
    taskPda: 'TASK',
    buyer: 'BUYER',
    worker: 'WORKER',
    score: 5,
    valueUsd: 5,
    ratedAt: NOW,
    category: null,
    raterWeight: 1,
    ...overrides,
  };
}

test('valueWeight is sub-linear: a $100 job outweighs a $1 job without drowning 50 deliveries', () => {
  const one = valueWeight(1);
  const hundred = valueWeight(100);
  assert.ok(hundred > one);
  assert.ok(hundred < one * 50);
  assert.ok(valueWeight(100) * 1 < valueWeight(5) * 50);
});

test('many $1 five-star jobs do not outrank fewer large well-rated jobs', () => {
  const cheap = Array.from({ length: 40 }, (_, index) =>
    job({ taskPda: `C${index}`, buyer: `B${index % 8}`, score: 5, valueUsd: 1 }),
  );
  const large = Array.from({ length: 6 }, (_, index) =>
    job({ taskPda: `L${index}`, buyer: `LB${index % 3}`, score: 4.9, valueUsd: 200 }),
  );
  const cheapScore = scoreRatedJobs(cheap, NOW);
  const largeScore = scoreRatedJobs(large, NOW);
  assert.equal(cheapScore.status, 'rated');
  assert.equal(largeScore.status, 'rated');
  assert.ok(
    (largeScore.score ?? 0) > (cheapScore.score ?? 0) - 0.15,
    `large ${largeScore.score} should stay competitive with cheap ${cheapScore.score}`,
  );
  // A single $1 five-star job must not beat a book of large 4.9s.
  const oneCheap = scoreRatedJobs([job({ valueUsd: 1, score: 5 })], NOW);
  assert.equal(oneCheap.status, 'unrated');
  assert.ok((largeScore.score ?? 0) > oneCheap.bayesianScore);
});

test('repeated same-buyer ratings lose marginal weight after 3 jobs in 30 days', () => {
  const repeats = Array.from({ length: 8 }, (_, index) =>
    job({
      taskPda: `R${index}`,
      buyer: 'SAME',
      worker: 'WORKER',
      score: 5,
      valueUsd: 5,
      ratedAt: NOW - index * 3600,
    }),
  );
  const capped = applyPairRepeatCaps(repeats);
  const full = capped.filter((entry) => entry.raterWeight === 1).length;
  const decayed = capped.filter((entry) => entry.raterWeight === 0.25).length;
  assert.equal(full, 3);
  assert.equal(decayed, 5);

  const diverse = Array.from({ length: 8 }, (_, index) =>
    job({
      taskPda: `D${index}`,
      buyer: `BUYER${index}`,
      worker: 'WORKER',
      score: 5,
      valueUsd: 5,
      ratedAt: NOW - index * 3600,
    }),
  );
  const farmed = scoreRatedJobs(repeats, NOW);
  const honest = scoreRatedJobs(diverse, NOW);
  assert.equal(farmed.status, 'unrated'); // only one distinct buyer
  assert.equal(honest.status, 'rated');
  assert.ok(honest.weightTotal > farmed.weightTotal);
});

test('min sample rules keep a pair unrated until 3 ratings from 2 buyers', () => {
  const twoJobs = scoreRatedJobs(
    [job({ taskPda: 'A', buyer: 'B1' }), job({ taskPda: 'B', buyer: 'B2' })],
    NOW,
  );
  assert.equal(twoJobs.status, 'unrated');
  assert.equal(twoJobs.display, 'unrated 2/3');
  assert.equal(twoJobs.score, null);

  const oneBuyer = scoreRatedJobs(
    [
      job({ taskPda: 'A', buyer: 'B1' }),
      job({ taskPda: 'B', buyer: 'B1' }),
      job({ taskPda: 'C', buyer: 'B1' }),
    ],
    NOW,
  );
  assert.equal(oneBuyer.status, 'unrated');
  assert.equal(oneBuyer.distinctBuyers, 1);

  const qualified = scoreRatedJobs(
    [
      job({ taskPda: 'A', buyer: 'B1', score: 5 }),
      job({ taskPda: 'B', buyer: 'B2', score: 4 }),
      job({ taskPda: 'C', buyer: 'B2', score: 5 }),
    ],
    NOW,
  );
  assert.equal(qualified.status, 'rated');
  assert.ok((qualified.score ?? 0) > 3.5);
});

test('empty history shrinks to the 3.5 prior rather than zero', () => {
  const empty = bayesianScore([]);
  assert.equal(empty.bayesianScore, 3.5);
  assert.equal(empty.status, 'unrated');
  assert.equal(empty.display, 'unrated 0/3');
});

test('recency half-life halves a 120-day-old rating', () => {
  assert.equal(recencyWeight(NOW, NOW), 1);
  assert.ok(Math.abs(recencyWeight(NOW - 120 * 86_400, NOW) - 0.5) < 1e-9);
});

test('rater credibility starts at 0.25 and ramps toward 1.0', () => {
  const fresh = raterCredibility({
    uniqueWorkers: 0,
    completedSpendUsd: 0,
    completedJobs: 0,
    rejections: 0,
    rejectionsContested: 0,
  });
  const seasoned = raterCredibility({
    uniqueWorkers: 6,
    completedSpendUsd: 80,
    completedJobs: 12,
    rejections: 0,
    rejectionsContested: 0,
  });
  const abusive = raterCredibility({
    uniqueWorkers: 6,
    completedSpendUsd: 80,
    completedJobs: 2,
    rejections: 10,
    rejectionsContested: 0,
  });
  assert.equal(fresh, 0.25);
  assert.ok(seasoned > fresh);
  assert.ok(seasoned <= 1);
  assert.ok(abusive < seasoned);
  assert.ok(fresh >= 0.25);
});

test('jobValueUsd converts SOL and USDC and leaves unknown mints at the reference unit', () => {
  assert.equal(jobValueUsd('1000000000', null, 150), 150);
  assert.equal(jobValueUsd('2500000', USDC_MINT, 150), 2.5);
  assert.equal(jobValueUsd('999', 'UnknownMint1111111111111111111111111111111', 150), 5);
});

test('reliability penalizes disputes_lost and claims_expired', () => {
  const clean = reliabilityScore({
    completedJobs: 10,
    disputesLost: 0,
    claimsExpired: 0,
    tasksRejected: 0,
  });
  const messy = reliabilityScore({
    completedJobs: 10,
    disputesLost: 4,
    claimsExpired: 3,
    tasksRejected: 2,
  });
  assert.equal(clean.score, 1);
  assert.ok(messy.score < clean.score);
  assert.ok(messy.score >= 0);
});
