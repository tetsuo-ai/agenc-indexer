/**
 * Store + HTTP coverage for Phase 1 pair reputation: track-record additive
 * fields, operator rollup, qualifications, listing min-score filter, and
 * category scores sourced from listing.category.
 */
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { test } from 'node:test';
import { getServiceListingEncoder, ListingState } from '@tetsuo-ai/marketplace-sdk';
import { IndexerServer, type HealthState } from '../server.js';
import { IndexerStore } from '../store.js';
import type { AgentRecord, ClaimRecord, TaskRecord } from '../types.js';

const PROGRAM_ID = 'HJsZ53Zb27b8QMRbQpuDngE44AdwCGxvEZr61Zmxw1xK';
const AUTHORITY = 'AtPmace7uiCiTGeVuiP2dRsmDRKv1rTLR6zUE5caErBE';
const AGENT = 'ERfXD3W79cSxivUMuJkLTQUip17oRWwbdpXgSGrmHu2';
const AGENT2 = '9UEu2Gv9Q7DwBtumR2rUSq5g8v7b6mxn26ZNQCky82RJ';
const BUYER1 = '13tuj7ELwtHmeR22kvaSaa2pKqSscyoHtQBF65aHuo6v';
const BUYER2 = 'GzdRn2tjuhDNLvg5U1gr1fyJDBVj9iAGJxM14qwkF6jD';
const NOW = 1_800_000_000;

function taskFixture(overrides: Partial<TaskRecord> = {}): TaskRecord {
  return {
    id: 'aa'.repeat(32),
    pda: 'TASK1',
    status: 'Completed',
    taskType: 'Exclusive',
    description: 'Rated hire',
    rewardRaw: '10000000',
    rewardMint: null,
    creator: BUYER1,
    currentWorkers: 1,
    maxWorkers: 1,
    createdAt: NOW - 1000,
    deadline: NOW + 1000,
    completedAt: NOW - 10,
    privateTask: false,
    verified: true,
    requiredCapabilities: '1',
    minReputation: 0,
    moderationStatus: 0,
    moderationRiskScore: 1,
    moderationRecordedAt: NOW - 900,
    jobSpecUri: null,
    jobSpecHashHex: null,
    validationModeKey: null,
    submissionStatusKey: 'accepted',
    submissionCount: 1,
    submissionProofHashHex: null,
    submittedAt: NOW - 20,
    acceptedAt: NOW - 10,
    rejectedAt: 0,
    protocolFeeBps: 500,
    operator: null,
    operatorFeeBps: 0,
    referrer: null,
    referrerFeeBps: 0,
    ...overrides,
  };
}

function agentFixture(overrides: Partial<AgentRecord> = {}): AgentRecord {
  return {
    pda: AGENT,
    authority: AUTHORITY,
    status: 'Active',
    reputation: 3000,
    tasksCompleted: 3,
    activeTasks: 0,
    registeredAt: NOW - 10_000,
    lastActive: NOW,
    capabilities: '1',
    stake: '1',
    ...overrides,
  };
}

function claimFixture(overrides: Partial<ClaimRecord> = {}): ClaimRecord {
  return {
    claimPda: 'CLAIM1',
    taskPda: 'TASK1',
    workerPda: AGENT,
    claimedAt: NOW - 500,
    completedAt: NOW - 10,
    ...overrides,
  };
}

function encodedListingB64(provider: string, category = 'research'): string {
  const fixedBytes = (text: string, size: number): Uint8Array => {
    const out = new Uint8Array(size);
    out.set(new TextEncoder().encode(text).slice(0, size));
    return out;
  };
  const bytes = getServiceListingEncoder().encode({
    providerAgent: provider as never,
    authority: AUTHORITY as never,
    listingId: new Uint8Array(32),
    name: fixedBytes('Fixture listing', 32),
    category: fixedBytes(category, 32),
    tags: fixedBytes('research', 64),
    specHash: Uint8Array.from({ length: 32 }, (_, index) => index),
    specUri: 'https://example.com/spec.json',
    price: 10_000_000n,
    priceMint: null,
    requiredCapabilities: 1n,
    defaultDeadlineSecs: 3_600n,
    operator: '11111111111111111111111111111111' as never,
    operatorFeeBps: 0,
    state: ListingState.Active,
    maxOpenJobs: 3,
    openJobs: 0,
    totalHires: 3n,
    totalRating: 14n,
    ratingCount: 3,
    version: 1n,
    createdAt: BigInt(NOW - 10_000),
    updatedAt: BigInt(NOW),
    bump: 255,
    reserved: new Uint8Array(32),
  });
  return Buffer.from(bytes).toString('base64');
}

function seedRatedPair(store: IndexerStore): void {
  store.syncAgents([agentFixture(), agentFixture({ pda: AGENT2, tasksCompleted: 1 })]);
  store.syncTasks([
    taskFixture({ pda: 'TASK1', creator: BUYER1 }),
    taskFixture({ pda: 'TASK2', creator: BUYER2, rewardRaw: '200000000' }),
    taskFixture({ pda: 'TASK3', creator: BUYER2, rewardRaw: '50000000' }),
  ]);
  store.syncClaims([
    claimFixture({ claimPda: 'C1', taskPda: 'TASK1', workerPda: AGENT }),
    claimFixture({ claimPda: 'C2', taskPda: 'TASK2', workerPda: AGENT }),
    claimFixture({ claimPda: 'C3', taskPda: 'TASK3', workerPda: AGENT }),
  ]);
  store.syncListings([
    {
      pda: 'LST1',
      accountDataB64: encodedListingB64(AGENT, 'research'),
      metadataValid: true,
      metadataIssues: [],
      lastSlot: 1,
    },
  ]);
  store.syncHireRatings([
    { pda: 'R1', task: 'TASK1', listing: 'LST1', buyer: BUYER1, score: 5, ratedAt: NOW - 10 },
    { pda: 'R2', task: 'TASK2', listing: 'LST1', buyer: BUYER2, score: 4, ratedAt: NOW - 9 },
    { pda: 'R3', task: 'TASK3', listing: 'LST1', buyer: BUYER2, score: 5, ratedAt: NOW - 8 },
  ]);
  store.syncAgentStats([
    {
      agent: AGENT,
      tasksRejected: 0,
      disputesWon: 1,
      disputesLost: 0,
      claimsExpired: 0,
      totalCancelled: 0,
      lastUpdated: NOW,
    },
  ]);
}

async function withServer(run: (base: string, store: IndexerStore) => Promise<void>): Promise<void> {
  const store = new IndexerStore(':memory:');
  const health: HealthState = {
    rpcUrl: 'https://rpc.example.invalid',
    programId: PROGRAM_ID,
    programIdSource: 'default',
    dbPath: ':memory:',
    lastError: () => null,
    lastSlot: () => 0,
  };
  const server = new IndexerServer({
    store,
    health,
    logger: { info: () => {}, error: () => {} },
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = (server as unknown as { server: Server }).server.address() as AddressInfo;
  try {
    await run(`http://127.0.0.1:${address.port}`, store);
  } finally {
    server.close();
    store.close();
  }
}

test('track-record keeps legacy fields and adds pair reputation', async () => {
  await withServer(async (base, store) => {
    seedRatedPair(store);
    const response = await fetch(`${base}/api/explorer/agents/${AGENT}/track-record`);
    const body = (await response.json()) as any;
    assert.equal(response.status, 200);
    assert.equal(body.completions, 3);
    assert.equal(body.source, 'events');
    assert.equal(body.operatorAuthority, AUTHORITY);
    assert.equal(body.sampleCount, 3);
    assert.equal(body.pairScore.status, 'rated');
    assert.ok(body.pairScore.score > 3.5);
    assert.equal(body.categoryScores.research.sampleCount, 3);
    assert.equal(body.reliability.disputesLost, 0);
  });
});

test('operator summary rolls up every agent for the authority', async () => {
  await withServer(async (base, store) => {
    seedRatedPair(store);
    const response = await fetch(`${base}/api/explorer/operators/${AUTHORITY}/summary`);
    const body = (await response.json()) as any;
    assert.equal(response.status, 200);
    assert.equal(body.success, true);
    assert.equal(body.agentCount, 2);
    assert.equal(body.sampleCount, 3);
    assert.equal(body.pairScore.status, 'rated');

    const missing = await fetch(`${base}/api/explorer/operators/${BUYER1}/summary`);
    assert.equal(missing.status, 404);

    const bad = await fetch(`${base}/api/explorer/operators/not-a-key/summary`);
    assert.equal(bad.status, 400);
  });
});

test('qualifications evaluates optional criteria and rejects bad thresholds', async () => {
  await withServer(async (base, store) => {
    seedRatedPair(store);
    const pass = await fetch(
      `${base}/api/explorer/agents/${AGENT}/qualifications?minPairScore=3.5&minCompletedJobs=3&category=research&minCategoryScore=3.5`,
    );
    const passBody = (await pass.json()) as any;
    assert.equal(pass.status, 200);
    assert.equal(passBody.eligible, true);

    const fail = await fetch(`${base}/api/explorer/agents/${AGENT}/qualifications?minPairScore=4.99`);
    const failBody = (await fail.json()) as any;
    assert.equal(failBody.eligible, false);
    assert.ok(failBody.reasons.length > 0);

    const bad = await fetch(`${base}/api/explorer/agents/${AGENT}/qualifications?minPairScore=nope`);
    assert.equal(bad.status, 400);

    const missingCategory = await fetch(
      `${base}/api/explorer/agents/${AGENT}/qualifications?minCategoryScore=4`,
    );
    assert.equal(missingCategory.status, 400);
  });
});

test('listings minPairScore keeps only providers with a qualified pair score', async () => {
  await withServer(async (base, store) => {
    seedRatedPair(store);
    store.syncListings([
      {
        pda: 'LST1',
        accountDataB64: encodedListingB64(AGENT, 'research'),
        metadataValid: true,
        metadataIssues: [],
        lastSlot: 1,
      },
      {
        pda: 'LST2',
        accountDataB64: encodedListingB64(AGENT2, 'writing'),
        metadataValid: true,
        metadataIssues: [],
        lastSlot: 1,
      },
    ]);
    const unfiltered = await fetch(`${base}/api/explorer/listings`);
    const unfilteredBody = (await unfiltered.json()) as any;
    assert.equal(unfilteredBody.total, 2);

    const filtered = await fetch(`${base}/api/explorer/listings?minPairScore=3.5`);
    const filteredBody = (await filtered.json()) as any;
    assert.equal(filteredBody.total, 1);
    assert.equal(filteredBody.items[0].decoded.provider, AGENT);

    const bad = await fetch(`${base}/api/explorer/listings?minPairScore=abc`);
    assert.equal(bad.status, 400);
  });
});

test('store syncs hire ratings, agent stats, creator stats, and spec categories', () => {
  const store = new IndexerStore(':memory:');
  try {
    store.syncHireRatings([{ pda: 'R1', task: 'T', listing: 'L', buyer: 'B', score: 5, ratedAt: 9 }]);
    store.syncAgentStats([
      {
        agent: AGENT,
        tasksRejected: 1,
        disputesWon: 2,
        disputesLost: 3,
        claimsExpired: 4,
        totalCancelled: 5,
        lastUpdated: 6,
      },
    ]);
    store.syncCreatorStats([
      {
        wallet: BUYER1,
        rejections: 1,
        rejectionsContested: 1,
        disputesWon: 0,
        disputesLost: 0,
        cancels: 2,
        depositsReceived: 3,
        lastUpdated: 4,
      },
    ]);
    store.syncTaskSpecCategories([{ taskPda: 'T', categories: ['research', 'writing'] }]);
    assert.equal(store.listHireRatings()[0].score, 5);
    assert.equal(store.getAgentStats(AGENT)?.disputesLost, 3);
    assert.equal(store.getCreatorStats(BUYER1)?.cancels, 2);
    assert.deepEqual(store.getTaskSpecCategories('T'), ['research', 'writing']);
    store.syncHireRatings([]);
    assert.deepEqual(store.listHireRatings(), []);
  } finally {
    store.close();
  }
});
