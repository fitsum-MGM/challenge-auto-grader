import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  assertTestDatabaseUrl,
  createDbClient,
  truncateAllTables,
  type PrismaClient,
} from '@grader/db';
import {
  assertTestRedisUrl,
  createSubmissionQueue,
  createSubmissionWorker,
  createTestSubmissionQueue,
  type TestSubmissionQueue,
} from '@grader/queue';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDemoHandler, createTransientFailTestHandler } from './demo-handler.js';
import { processSubmission, type ProcessSubmissionLogger } from './process-submission.js';
import { startReconcilerLoop } from './reconciler.js';

function createSilentLogger(): ProcessSubmissionLogger {
  return {
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
  };
}

describe('worker end-to-end integration', () => {
  let db: PrismaClient;
  let redisUrl: string;
  let testQueue: TestSubmissionQueue;

  beforeAll(() => {
    const dbUrl = assertTestDatabaseUrl(process.env.TEST_DATABASE_URL);
    db = createDbClient(dbUrl);

    redisUrl = assertTestRedisUrl(process.env.TEST_REDIS_URL);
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

  async function seedQueuedSubmission() {
    const challenge = await db.challenge.create({
      data: {
        name: 'Worker E2E Challenge',
        repo: `org/e2e-${randomUUID()}`,
        runnerType: 'node',
        config: { timeoutSeconds: 60 },
      },
    });
    const candidate = await db.candidate.create({
      data: {
        githubUsername: `e2e-${randomUUID().slice(0, 8)}`,
      },
    });
    return db.submission.create({
      data: {
        challengeId: challenge.id,
        candidateId: candidate.id,
        prNumber: 1,
        commitSha: '2222222222222222222222222222222222222222',
        status: 'queued',
      },
    });
  }

  it('processes an enqueued submission end-to-end with demo handler and creates one run', async () => {
    const submission = await seedQueuedSubmission();
    const logger = createSilentLogger();
    const handler = createDemoHandler({ logger });

    const worker = createSubmissionWorker({
      redisUrl,
      prefix: testQueue.prefix,
      concurrency: 1,
      logger,
      processor: async (data, attempt) => {
        await processSubmission({ db, handler, logger, attempt }, data);
      },
    });

    try {
      await testQueue.enqueue(submission.id);

      const deadline = Date.now() + 5000;
      let status: string | undefined;
      while (Date.now() < deadline) {
        const current = await db.submission.findUniqueOrThrow({ where: { id: submission.id } });
        status = current.status;
        if (status === 'completed') {
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
      }

      expect(status).toBe('completed');
      const runs = await db.gradingRun.findMany({ where: { submissionId: submission.id } });
      expect(runs).toHaveLength(1);
      expect(runs[0].status).toBe('completed');
    } finally {
      await worker.close();
    }
  });

  it('completes an active 500ms submission before graceful worker.close() resolves', async () => {
    const submission = await seedQueuedSubmission();
    const logger = createSilentLogger();

    let jobStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      jobStarted = resolve;
    });

    const worker = createSubmissionWorker({
      redisUrl,
      prefix: testQueue.prefix,
      concurrency: 1,
      logger,
      processor: async (data, attempt) => {
        await processSubmission(
          {
            db,
            logger,
            attempt,
            handler: async () => {
              jobStarted();
              await new Promise((resolve) => setTimeout(resolve, 500));
              return { outcome: 'completed' };
            },
          },
          data,
        );
      },
    });

    await testQueue.enqueue(submission.id);
    await started;

    await worker.close();

    const updated = await db.submission.findUniqueOrThrow({ where: { id: submission.id } });
    expect(updated.status).toBe('completed');

    const activeJobs = await testQueue.queue.getActive();
    expect(activeJobs).toHaveLength(0);
  });

  it('retries transient failures via BullMQ backoff and completes on attempt 3 with 3 runs', async () => {
    const submission = await seedQueuedSubmission();
    const logger = createSilentLogger();
    const fastQueue = createSubmissionQueue({
      redisUrl,
      prefix: testQueue.prefix,
      backoffDelayMs: 50,
    });
    const handler = createTransientFailTestHandler(2);

    const worker = createSubmissionWorker({
      redisUrl,
      prefix: testQueue.prefix,
      concurrency: 1,
      logger,
      processor: async (data, _attempt, meta) => {
        await processSubmission(
          {
            db,
            handler,
            logger,
            attemptsMade: meta.attemptsMade,
            maxAttempts: meta.maxAttempts,
          },
          data,
        );
      },
    });

    try {
      await fastQueue.enqueue(submission.id);

      const deadline = Date.now() + 5000;
      let status: string | undefined;
      while (Date.now() < deadline) {
        const current = await db.submission.findUniqueOrThrow({ where: { id: submission.id } });
        status = current.status;
        if (status === 'completed') {
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 40));
      }

      expect(status).toBe('completed');
      const runs = await db.gradingRun.findMany({
        where: { submissionId: submission.id },
        orderBy: { attempt: 'asc' },
      });
      expect(runs).toHaveLength(3);
      expect(runs.map((r) => [r.attempt, r.status])).toEqual([
        [1, 'error'],
        [2, 'error'],
        [3, 'completed'],
      ]);
    } finally {
      await worker.close();
      await fastQueue.close();
    }
  });

  it('recovers and completes a job after the first worker process is killed with SIGKILL', async () => {
    const submission = await seedQueuedSubmission();
    const dbUrl = assertTestDatabaseUrl(process.env.TEST_DATABASE_URL);
    const logger = createSilentLogger();

    const processSubmissionHref = new URL('./process-submission.ts', import.meta.url).href;
    const childScript = `
      import { createDbClient } from '@grader/db';
      import { createSubmissionWorker } from '@grader/queue';
      import { processSubmission } from ${JSON.stringify(processSubmissionHref)};

      const db = createDbClient(process.env.CHILD_DB_URL);
      const logger = { info: () => {}, warn: () => {}, error: () => {} };
      createSubmissionWorker({
        redisUrl: process.env.CHILD_REDIS_URL,
        prefix: process.env.CHILD_PREFIX,
        concurrency: 1,
        lockDuration: 500,
        stalledInterval: 200,
        maxStalledCount: 2,
        logger,
        processor: async (data, _attempt, meta) => {
          await processSubmission(
            {
              db,
              logger,
              attemptsMade: meta.attemptsMade,
              maxAttempts: meta.maxAttempts,
              handler: () => new Promise(() => {}),
            },
            data,
          );
        },
      });
    `;

    const child = spawn(
      process.execPath,
      ['--import', 'tsx', '--conditions', 'source', '--input-type=module', '-e', childScript],
      {
        cwd: process.cwd(),
        env: {
          ...process.env,
          CHILD_DB_URL: dbUrl,
          CHILD_REDIS_URL: redisUrl,
          CHILD_PREFIX: testQueue.prefix,
        },
        stdio: 'ignore',
      },
    );

    try {
      await testQueue.enqueue(submission.id);

      // Wait until the child worker has claimed the submission and created its running grading_runs row.
      const claimDeadline = Date.now() + 8000;
      let claimed = false;
      while (Date.now() < claimDeadline) {
        const runs = await db.gradingRun.findMany({ where: { submissionId: submission.id } });
        if (runs.length === 1 && runs[0].status === 'running') {
          claimed = true;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 40));
      }
      expect(claimed).toBe(true);

      child.kill('SIGKILL');
      await new Promise<void>((resolve) => child.once('exit', () => resolve()));

      const recoveryWorker = createSubmissionWorker({
        redisUrl,
        prefix: testQueue.prefix,
        concurrency: 1,
        lockDuration: 500,
        stalledInterval: 200,
        maxStalledCount: 2,
        logger,
        processor: async (data, _attempt, meta) => {
          await processSubmission(
            {
              db,
              logger,
              attemptsMade: meta.attemptsMade,
              maxAttempts: meta.maxAttempts,
              handler: () => Promise.resolve({ outcome: 'completed' }),
            },
            data,
          );
        },
      });

      try {
        const recoverDeadline = Date.now() + 6000;
        let status: string | undefined;
        while (Date.now() < recoverDeadline) {
          const current = await db.submission.findUniqueOrThrow({ where: { id: submission.id } });
          status = current.status;
          if (status === 'completed') {
            break;
          }
          await new Promise((resolve) => setTimeout(resolve, 50));
        }

        expect(status).toBe('completed');
        const runs = await db.gradingRun.findMany({
          where: { submissionId: submission.id },
          orderBy: { attempt: 'asc' },
        });
        expect(runs).toHaveLength(2);
        expect(runs[0].status).toBe('error');
        expect(runs[0].failureReason).toBe('abandoned');
        expect(runs[1].status).toBe('completed');
      } finally {
        await recoveryWorker.close();
      }
    } finally {
      if (child.exitCode === null) {
        child.kill('SIGKILL');
      }
    }
  }, 15_000);

  it('stops the reconciler interval on shutdown while closing the worker cleanly', async () => {
    vi.useFakeTimers();
    const logger = createSilentLogger();
    const enqueueSpy = vi.spyOn(testQueue, 'enqueue');
    const getStateSpy = vi.spyOn(testQueue, 'getSubmissionJobState');
    const dbFindManySpy = vi.spyOn(db.submission, 'findMany').mockResolvedValue([]);
    const runFindManySpy = vi.spyOn(db.gradingRun, 'findMany').mockResolvedValue([]);

    try {
      const loop = startReconcilerLoop(
        {
          db,
          queue: testQueue,
          queuedAfterSeconds: 300,
          stuckAfterSeconds: 360,
          logger,
        },
        100,
      );

      await vi.advanceTimersByTimeAsync(250);
      const callsBeforeStop = dbFindManySpy.mock.calls.length;
      expect(callsBeforeStop).toBeGreaterThanOrEqual(2);

      loop.stop();
      await vi.advanceTimersByTimeAsync(500);
      expect(dbFindManySpy.mock.calls.length).toBe(callsBeforeStop);
    } finally {
      vi.useRealTimers();
      enqueueSpy.mockRestore();
      getStateSpy.mockRestore();
      dbFindManySpy.mockRestore();
      runFindManySpy.mockRestore();
    }

    const worker = createSubmissionWorker({
      redisUrl,
      prefix: testQueue.prefix,
      concurrency: 1,
      logger: createSilentLogger(),
      processor: () => Promise.resolve(),
    });
    await worker.close();
  });
});
