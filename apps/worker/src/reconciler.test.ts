import { randomUUID } from 'node:crypto';
import {
  assertTestDatabaseUrl,
  createDbClient,
  truncateAllTables,
  type PrismaClient,
} from '@grader/db';
import {
  assertTestRedisUrl,
  createSubmissionWorker,
  createTestSubmissionQueue,
  type TestSubmissionQueue,
} from '@grader/queue';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { reconcile, type ReconcilerLogger } from './reconciler.js';

function createSilentLogger(): ReconcilerLogger {
  return {
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
  };
}

describe('reconcile', () => {
  let db: PrismaClient;
  let testQueue: TestSubmissionQueue;

  beforeAll(() => {
    const dbUrl = assertTestDatabaseUrl(process.env.TEST_DATABASE_URL);
    db = createDbClient(dbUrl);

    const redisUrl = assertTestRedisUrl(process.env.TEST_REDIS_URL);
    testQueue = createTestSubmissionQueue(redisUrl);
  });

  beforeEach(async () => {
    await truncateAllTables(db);
    await testQueue.cleanup();
  });

  afterAll(async () => {
    await testQueue.cleanup();
    await testQueue.close();
    await db.$disconnect();
  });

  async function createSubmission(overrides?: {
    status?: 'queued' | 'running' | 'completed';
    createdAt?: Date;
  }) {
    const challenge = await db.challenge.create({
      data: {
        name: 'Reconciler Test Challenge',
        repo: `org/reconcile-${randomUUID()}`,
        runnerType: 'node',
        config: { timeoutSeconds: 60 },
      },
    });
    const candidate = await db.candidate.create({
      data: {
        githubUsername: `rec-${randomUUID().slice(0, 8)}`,
      },
    });
    return db.submission.create({
      data: {
        challengeId: challenge.id,
        candidateId: candidate.id,
        prNumber: 1,
        commitSha: '3333333333333333333333333333333333333333',
        status: overrides?.status ?? 'queued',
        ...(overrides?.createdAt !== undefined ? { createdAt: overrides.createdAt } : {}),
      },
    });
  }

  it('re-enqueues old queued submissions without active jobs, skips young and waiting ones, and replaces completed jobs', async () => {
    const now = new Date('2026-12-01T12:00:00.000Z');
    const oldCreatedAt = new Date(now.getTime() - 600 * 1000);
    const youngCreatedAt = new Date(now.getTime() - 10 * 1000);

    const oldNoJob = await createSubmission({ status: 'queued', createdAt: oldCreatedAt });
    const youngNoJob = await createSubmission({ status: 'queued', createdAt: youngCreatedAt });
    const oldWaiting = await createSubmission({ status: 'queued', createdAt: oldCreatedAt });
    const oldCompletedJob = await createSubmission({ status: 'queued', createdAt: oldCreatedAt });

    // Seed a completed job for oldCompletedJob by processing it with a worker and removeOnComplete: false.
    const redisUrl = assertTestRedisUrl(process.env.TEST_REDIS_URL);
    const worker = createSubmissionWorker({
      redisUrl,
      prefix: testQueue.prefix,
      concurrency: 1,
      processor: () => Promise.resolve(),
    });
    try {
      await testQueue.queue.add(
        'grade-submission',
        { submissionId: oldCompletedJob.id },
        { jobId: oldCompletedJob.id, removeOnComplete: false },
      );
      const deadline = Date.now() + 3000;
      while (Date.now() < deadline) {
        if ((await testQueue.getSubmissionJobState(oldCompletedJob.id)) === 'completed') {
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    } finally {
      await worker.close();
    }
    expect(await testQueue.getSubmissionJobState(oldCompletedJob.id)).toBe('completed');

    // Now enqueue oldWaiting after the completing worker has closed so it stays waiting.
    await testQueue.enqueue(oldWaiting.id);

    const result = await reconcile({
      db,
      queue: testQueue,
      now: () => now,
      queuedAfterSeconds: 300,
      stuckAfterSeconds: 360,
      logger: createSilentLogger(),
    });

    expect(result).toEqual({ requeued: 2, abandoned: 0 });
    expect(await testQueue.getSubmissionJobState(oldNoJob.id)).toBe('waiting');
    expect(await testQueue.getSubmissionJobState(youngNoJob.id)).toBeNull();
    expect(await testQueue.getSubmissionJobState(oldWaiting.id)).toBe('waiting');
    expect(await testQueue.getSubmissionJobState(oldCompletedJob.id)).toBe('waiting');
  });

  it('marks stuck running submissions and open runs as error/abandoned while leaving fresh ones untouched', async () => {
    const now = new Date('2026-12-01T12:00:00.000Z');
    const stuckStartedAt = new Date(now.getTime() - 400 * 1000);
    const freshStartedAt = new Date(now.getTime() - 30 * 1000);

    const stuckSub = await createSubmission({ status: 'running' });
    const stuckRun = await db.gradingRun.create({
      data: {
        submissionId: stuckSub.id,
        status: 'running',
        startedAt: stuckStartedAt,
        attempt: 1,
      },
    });

    const freshSub = await createSubmission({ status: 'running' });
    const freshRun = await db.gradingRun.create({
      data: {
        submissionId: freshSub.id,
        status: 'running',
        startedAt: freshStartedAt,
        attempt: 1,
      },
    });

    const result = await reconcile({
      db,
      queue: testQueue,
      now: () => now,
      queuedAfterSeconds: 300,
      stuckAfterSeconds: 360,
      logger: createSilentLogger(),
    });

    expect(result).toEqual({ requeued: 0, abandoned: 1 });

    const updatedStuckSub = await db.submission.findUniqueOrThrow({ where: { id: stuckSub.id } });
    const updatedStuckRun = await db.gradingRun.findUniqueOrThrow({ where: { id: stuckRun.id } });
    expect(updatedStuckSub.status).toBe('error');
    expect(updatedStuckRun.status).toBe('error');
    expect(updatedStuckRun.failureReason).toBe('abandoned');
    expect(updatedStuckRun.finishedAt).toEqual(now);

    const updatedFreshSub = await db.submission.findUniqueOrThrow({ where: { id: freshSub.id } });
    const updatedFreshRun = await db.gradingRun.findUniqueOrThrow({ where: { id: freshRun.id } });
    expect(updatedFreshSub.status).toBe('running');
    expect(updatedFreshRun.status).toBe('running');
    expect(updatedFreshRun.finishedAt).toBeNull();
  });

  it('is idempotent and safe under two concurrent reconcile calls', async () => {
    const now = new Date('2026-12-01T12:00:00.000Z');
    const oldCreatedAt = new Date(now.getTime() - 600 * 1000);
    const oldQueued = await createSubmission({ status: 'queued', createdAt: oldCreatedAt });

    await Promise.all([
      reconcile({
        db,
        queue: testQueue,
        now: () => now,
        queuedAfterSeconds: 300,
        stuckAfterSeconds: 360,
        logger: createSilentLogger(),
      }),
      reconcile({
        db,
        queue: testQueue,
        now: () => now,
        queuedAfterSeconds: 300,
        stuckAfterSeconds: 360,
        logger: createSilentLogger(),
      }),
    ]);

    const jobs = await testQueue.queue.getJobs();
    expect(jobs).toHaveLength(1);
    expect(jobs[0]?.id).toBe(oldQueued.id);
  });
});
