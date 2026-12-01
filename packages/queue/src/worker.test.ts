import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  assertTestRedisUrl,
  createSubmissionWorker,
  createTestSubmissionQueue,
  type SubmissionWorker,
  type TestSubmissionQueue,
} from './index.js';

describe('submission worker', () => {
  let redisUrl: string;
  let testQueue: TestSubmissionQueue;

  beforeAll(() => {
    redisUrl = assertTestRedisUrl(process.env.TEST_REDIS_URL);
    testQueue = createTestSubmissionQueue(redisUrl);
  });

  beforeEach(async () => {
    await testQueue.cleanup();
  });

  afterAll(async () => {
    await testQueue.cleanup();
    await testQueue.close();
  });

  it('passes job data and 1-based attempt number to the processor', async () => {
    const submissionId = randomUUID();
    let receivedData: unknown;
    let receivedAttempt: number | undefined;
    let resolveDone!: () => void;
    const done = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });

    const worker: SubmissionWorker = createSubmissionWorker({
      redisUrl,
      prefix: testQueue.prefix,
      concurrency: 1,
      processor: (data, attempt) => {
        receivedData = data;
        receivedAttempt = attempt;
        resolveDone();
        return Promise.resolve();
      },
    });

    try {
      await testQueue.enqueue(submissionId);
      await done;

      expect(receivedData).toEqual({ submissionId });
      expect(receivedAttempt).toBe(1);
    } finally {
      await worker.close();
    }
  });

  it('respects configured concurrency of 2 across 5 blocking jobs', async () => {
    let activeCount = 0;
    let maxActiveCount = 0;
    let completedCount = 0;
    let resolveAll!: () => void;
    const allDone = new Promise<void>((resolve) => {
      resolveAll = resolve;
    });

    const worker: SubmissionWorker = createSubmissionWorker({
      redisUrl,
      prefix: testQueue.prefix,
      concurrency: 2,
      processor: async () => {
        activeCount += 1;
        if (activeCount > maxActiveCount) {
          maxActiveCount = activeCount;
        }
        await new Promise((resolve) => setTimeout(resolve, 120));
        activeCount -= 1;
        completedCount += 1;
        if (completedCount === 5) {
          resolveAll();
        }
      },
    });

    try {
      await Promise.all(Array.from({ length: 5 }, () => testQueue.enqueue(randomUUID())));
      await allDone;

      expect(maxActiveCount).toBe(2);
    } finally {
      await worker.close();
    }
  });

  it('close() waits for the active job to finish before resolving', async () => {
    let jobStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      jobStarted = resolve;
    });
    let jobFinished = false;

    const worker: SubmissionWorker = createSubmissionWorker({
      redisUrl,
      prefix: testQueue.prefix,
      concurrency: 1,
      processor: async () => {
        jobStarted();
        await new Promise((resolve) => setTimeout(resolve, 500));
        jobFinished = true;
      },
    });

    await testQueue.enqueue(randomUUID());
    await started;

    expect(jobFinished).toBe(false);
    await worker.close();
    expect(jobFinished).toBe(true);
  });
});
