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
import { createDemoHandler } from './demo-handler.js';
import { processSubmission, type ProcessSubmissionLogger } from './process-submission.js';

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
});
