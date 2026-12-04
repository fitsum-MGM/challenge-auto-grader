import { randomUUID } from 'node:crypto';
import {
  assertTestDatabaseUrl,
  createDbClient,
  truncateAllTables,
  type Prisma,
  type PrismaClient,
} from '@grader/db';
import { DEFAULT_SCORING_CONFIG, scoreRun } from '@grader/scoring';
import { generateFingerprints } from '@grader/similarity';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { processSubmission, type ProcessSubmissionLogger } from './process-submission.js';
import {
  resolveSimilarityThreshold,
  runSimilarityCheck,
  runSimilarityCheckSafely,
} from './similarity-job.js';

function makeCapturingLogger(): {
  logger: ProcessSubmissionLogger;
  entries: Array<{ level: string; obj: Record<string, unknown>; msg?: string }>;
} {
  const entries: Array<{ level: string; obj: Record<string, unknown>; msg?: string }> = [];
  return {
    entries,
    logger: {
      info: (obj, msg) => entries.push({ level: 'info', obj, msg }),
      warn: (obj, msg) => entries.push({ level: 'warn', obj, msg }),
      error: (obj, msg) => entries.push({ level: 'error', obj, msg }),
    },
  };
}

const SAMPLE_SOLUTION_A = `
  export async function createOrder(items: Array<{ price: number; qty: number }>, taxRate: number) {
    let subtotal = 0;
    for (const item of items) {
      if (item.qty <= 0) {
        throw new Error('Invalid quantity');
      }
      subtotal += item.price * item.qty;
    }
    const tax = subtotal * taxRate;
    return { subtotal, tax, total: subtotal + tax };
  }
`;

const SAMPLE_SOLUTION_CLONE = `
  export async function computeInvoice(
    entries: Array<{ unitPrice: number; count: number }>,
    rate: number
  ) {
    let sum = 0;
    for (const entry of entries) {
      if (entry.count <= 0) {
        throw new Error("Bad quantity");
      }
      sum += entry.unitPrice * entry.count;
    }
    const computedTax = sum * rate;
    return { sum, computedTax, grandTotal: sum + computedTax };
  }
`;

const SAMPLE_SOLUTION_DIFFERENT = `
  export class HealthRegistry {
    private checks = new Map<string, () => boolean>();

    register(name: string, fn: () => boolean): void {
      this.checks.set(name, fn);
    }

    evaluateAll(): Record<string, boolean> {
      const out: Record<string, boolean> = {};
      for (const [key, fn] of this.checks.entries()) {
        out[key] = fn();
      }
      return out;
    }
  }
`;

function makeScoreBreakdown() {
  return scoreRun(
    {
      report: {
        schemaVersion: 1,
        harness: { id: 'node-crud', version: '1.0.0' },
        port: 3000,
        serverReady: true,
        readyMs: 10,
        tests: [
          {
            id: 't-1',
            requirement: 'REQ-1',
            level: 'required',
            status: 'passed',
            durationMs: 5,
          },
        ],
      },
      findings: [],
    },
    DEFAULT_SCORING_CONFIG,
  );
}

describe('Worker similarity job & persistence', () => {
  let db: PrismaClient;

  beforeAll(() => {
    const url = assertTestDatabaseUrl(process.env.TEST_DATABASE_URL);
    db = createDbClient(url);
  });

  beforeEach(async () => {
    await truncateAllTables(db);
  });

  afterAll(async () => {
    await db.$disconnect();
  });

  it('creates a similarity_flags record for similar submissions from two different candidates', async () => {
    const { logger } = makeCapturingLogger();
    const challenge = await db.challenge.create({
      data: {
        name: 'Similarity Test Challenge',
        repo: `org/sim-${randomUUID().slice(0, 6)}`,
        runnerType: 'node-crud',
        config: {},
      },
    });
    const cand1 = await db.candidate.create({ data: { githubUsername: 'alice-dev' } });
    const cand2 = await db.candidate.create({ data: { githubUsername: 'bob-dev' } });

    const sub1 = await db.submission.create({
      data: {
        challengeId: challenge.id,
        candidateId: cand1.id,
        prNumber: 1,
        commitSha: 'a'.repeat(40),
        status: 'queued',
      },
    });
    const sub2 = await db.submission.create({
      data: {
        challengeId: challenge.id,
        candidateId: cand2.id,
        prNumber: 2,
        commitSha: 'b'.repeat(40),
        status: 'queued',
      },
    });

    const profile1 = generateFingerprints([{ path: 'src/orders.ts', content: SAMPLE_SOLUTION_A }]);
    const profile2 = generateFingerprints([
      { path: 'src/invoice.ts', content: SAMPLE_SOLUTION_CLONE },
    ]);

    await processSubmission(
      {
        db,
        logger,
        handler: () =>
          Promise.resolve({
            outcome: 'completed',
            scored: {
              result: makeScoreBreakdown(),
              fingerprints: profile1,
              quality: { findings: [], server: null, attempts: 1, selectedAttempt: 0 },
            },
          }),
      },
      { submissionId: sub1.id },
    );

    await processSubmission(
      {
        db,
        logger,
        handler: () =>
          Promise.resolve({
            outcome: 'completed',
            scored: {
              result: makeScoreBreakdown(),
              fingerprints: profile2,
              quality: { findings: [], server: null, attempts: 1, selectedAttempt: 0 },
            },
          }),
      },
      { submissionId: sub2.id },
    );

    const flags = await db.similarityFlag.findMany();
    expect(flags).toHaveLength(1);
    const [expectedA, expectedB] = [sub1.id, sub2.id].sort();
    expect(flags[0].submissionAId).toBe(expectedA);
    expect(flags[0].submissionBId).toBe(expectedB);
    expect(Number(flags[0].similarity)).toBeGreaterThanOrEqual(0.75);
    expect(flags[0].reviewed).toBe(false);
  });

  it('does not self-flag multiple submissions from the same candidate', async () => {
    const { logger } = makeCapturingLogger();
    const challenge = await db.challenge.create({
      data: {
        name: 'Self Flag Test',
        repo: `org/self-${randomUUID().slice(0, 6)}`,
        runnerType: 'node-crud',
        config: {},
      },
    });
    const cand = await db.candidate.create({ data: { githubUsername: 'alice-dev' } });

    const sub1 = await db.submission.create({
      data: {
        challengeId: challenge.id,
        candidateId: cand.id,
        prNumber: 1,
        commitSha: '1'.repeat(40),
        status: 'queued',
      },
    });
    const sub2 = await db.submission.create({
      data: {
        challengeId: challenge.id,
        candidateId: cand.id,
        prNumber: 2,
        commitSha: '2'.repeat(40),
        status: 'queued',
      },
    });

    const profile = generateFingerprints([{ path: 'src/orders.ts', content: SAMPLE_SOLUTION_A }]);

    for (const sub of [sub1, sub2]) {
      await processSubmission(
        {
          db,
          logger,
          handler: () =>
            Promise.resolve({
              outcome: 'completed',
              scored: {
                result: makeScoreBreakdown(),
                fingerprints: profile,
                quality: { findings: [], server: null, attempts: 1, selectedAttempt: 0 },
              },
            }),
        },
        { submissionId: sub.id },
      );
    }

    const flags = await db.similarityFlag.findMany();
    expect(flags).toHaveLength(0);
  });

  it('updates existing flags idempotently on regrade and preserves reviewed=true unless similarity changes significantly', async () => {
    const { logger } = makeCapturingLogger();
    const challenge = await db.challenge.create({
      data: {
        name: 'Idempotent Regrade Test',
        repo: `org/regrade-${randomUUID().slice(0, 6)}`,
        runnerType: 'node-crud',
        config: { similarityThreshold: 0.3 },
      },
    });
    const cand1 = await db.candidate.create({ data: { githubUsername: 'alice-dev' } });
    const cand2 = await db.candidate.create({ data: { githubUsername: 'bob-dev' } });

    const sub1 = await db.submission.create({
      data: {
        challengeId: challenge.id,
        candidateId: cand1.id,
        prNumber: 1,
        commitSha: 'a'.repeat(40),
        status: 'completed',
      },
    });
    const run1 = await db.gradingRun.create({
      data: { submissionId: sub1.id, status: 'completed', attempt: 1 },
    });
    const profile1 = generateFingerprints([{ path: 'src/orders.ts', content: SAMPLE_SOLUTION_A }]);
    await db.result.create({
      data: {
        runId: run1.id,
        testsPassed: 1,
        testsTotal: 1,
        quality: {},
        scoreTotal: 90,
        scoreBreakdown: makeScoreBreakdown(),
        fingerprints: profile1 as unknown as Prisma.InputJsonValue,
      },
    });

    const sub2 = await db.submission.create({
      data: {
        challengeId: challenge.id,
        candidateId: cand2.id,
        prNumber: 2,
        commitSha: 'b'.repeat(40),
        status: 'completed',
      },
    });
    const run2 = await db.gradingRun.create({
      data: { submissionId: sub2.id, status: 'completed', attempt: 1 },
    });
    const profile2 = generateFingerprints([
      { path: 'src/invoice.ts', content: SAMPLE_SOLUTION_CLONE },
    ]);

    await runSimilarityCheck({
      db,
      submissionId: sub2.id,
      runId: run2.id,
      profile: profile2,
      logger,
    });

    const [subA, subB] = [sub1.id, sub2.id].sort();
    await db.similarityFlag.update({
      where: { submissionAId_submissionBId: { submissionAId: subA, submissionBId: subB } },
      data: { reviewed: true },
    });

    // Re-run with identical profile -> should preserve reviewed = true and not duplicate
    await runSimilarityCheck({
      db,
      submissionId: sub2.id,
      runId: run2.id,
      profile: profile2,
      logger,
    });

    const flagsAfterSame = await db.similarityFlag.findMany();
    expect(flagsAfterSame).toHaveLength(1);
    expect(flagsAfterSame[0].reviewed).toBe(true);

    // Re-run with significantly changed similarity (appending unrelated file lowers Jaccard) -> resets reviewed = false
    const alteredProfile2 = generateFingerprints([
      { path: 'src/invoice.ts', content: SAMPLE_SOLUTION_CLONE },
      { path: 'src/health.ts', content: SAMPLE_SOLUTION_DIFFERENT },
    ]);
    await runSimilarityCheck({
      db,
      submissionId: sub2.id,
      runId: run2.id,
      profile: alteredProfile2,
      logger,
    });

    const flagsAfterChange = await db.similarityFlag.findMany();
    expect(flagsAfterChange).toHaveLength(1);
    expect(flagsAfterChange[0].reviewed).toBe(false);
  });

  it('isolates similarity errors so they never fail the primary grading run', async () => {
    const { logger, entries } = makeCapturingLogger();
    const brokenDb = {
      submission: {
        findUnique: () => Promise.reject(new Error('DB connection lost')),
      },
    } as unknown as PrismaClient;

    const profile = generateFingerprints([{ path: 'src/orders.ts', content: SAMPLE_SOLUTION_A }]);
    await expect(
      runSimilarityCheckSafely({
        db: brokenDb,
        submissionId: randomUUID(),
        runId: randomUUID(),
        profile,
        logger,
      }),
    ).resolves.toBeUndefined();

    expect(entries.some((e) => e.level === 'error')).toBe(true);
    expect(resolveSimilarityThreshold({ similarityThreshold: 0.8 })).toBe(0.8);
    expect(resolveSimilarityThreshold({})).toBe(0.75);
  });
});
