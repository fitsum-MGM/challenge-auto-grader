import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  FEEDBACK_JOB_ATTEMPTS,
  FEEDBACK_JOB_BACKOFF_DELAY_MS,
  FEEDBACK_JOB_COMPLETE_MAX_AGE_SECONDS,
  FEEDBACK_JOB_COMPLETE_MAX_COUNT,
  FEEDBACK_JOB_FAIL_MAX_AGE_SECONDS,
  InvalidSubmissionIdError,
  SYNC_FEEDBACK_JOB_NAME,
  createFeedbackWorker,
  createTestFeedbackQueue,
  type TestFeedbackQueue,
} from './index.js';

describe('createFeedbackQueue', () => {
  let feedbackQueue: TestFeedbackQueue;

  beforeAll(() => {
    feedbackQueue = createTestFeedbackQueue(process.env.TEST_REDIS_URL);
  });

  beforeEach(async () => {
    await feedbackQueue.cleanup();
  });

  afterAll(async () => {
    await feedbackQueue.cleanup();
    await feedbackQueue.close();
  });

  it('rejects non-UUID submissionId without touching Redis', async () => {
    await expect(feedbackQueue.enqueue('not-a-uuid')).rejects.toBeInstanceOf(
      InvalidSubmissionIdError,
    );
    const waiting = await feedbackQueue.queue.getWaiting();
    expect(waiting).toHaveLength(0);
  });

  it('enqueues a job named sync-feedback with { submissionId }, attempts 5, exponential backoff 10000ms, and no custom jobId', async () => {
    const submissionId = randomUUID();
    await feedbackQueue.enqueue(submissionId);
    await feedbackQueue.enqueue(submissionId);

    const waiting = await feedbackQueue.queue.getWaiting();
    expect(waiting).toHaveLength(2);
    for (const job of waiting) {
      expect(job.name).toBe(SYNC_FEEDBACK_JOB_NAME);
      expect(job.data).toEqual({ submissionId });
      expect(job.opts.attempts).toBe(FEEDBACK_JOB_ATTEMPTS);
      expect(job.opts.backoff).toEqual({
        type: 'exponential',
        delay: FEEDBACK_JOB_BACKOFF_DELAY_MS,
      });
      expect(job.opts.removeOnComplete).toEqual({
        age: FEEDBACK_JOB_COMPLETE_MAX_AGE_SECONDS,
        count: FEEDBACK_JOB_COMPLETE_MAX_COUNT,
      });
      expect(job.opts.removeOnFail).toEqual({
        age: FEEDBACK_JOB_FAIL_MAX_AGE_SECONDS,
      });
    }
  });

  it('processes enqueued feedback jobs with createFeedbackWorker', async () => {
    const submissionId = randomUUID();
    const seen: unknown[] = [];

    let resolveDone!: () => void;
    const done = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });

    const worker = createFeedbackWorker({
      redisUrl: process.env.TEST_REDIS_URL!,
      prefix: feedbackQueue.prefix,
      concurrency: 1,
      processor: (data) => {
        seen.push(data);
        resolveDone();
        return Promise.resolve();
      },
    });

    try {
      await feedbackQueue.enqueue(submissionId);
      await done;
      expect(seen).toEqual([{ submissionId }]);
    } finally {
      await worker.close();
    }
  });
});
