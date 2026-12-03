import { Queue } from 'bullmq';
import { InvalidSubmissionIdError, type SubmissionJobData } from './queue.js';

export const FEEDBACK_QUEUE_NAME = 'feedback';
export const SYNC_FEEDBACK_JOB_NAME = 'sync-feedback';

export const FEEDBACK_JOB_ATTEMPTS = 5;
export const FEEDBACK_JOB_BACKOFF_DELAY_MS = 10_000;
export const FEEDBACK_JOB_COMPLETE_MAX_AGE_SECONDS = 3600;
export const FEEDBACK_JOB_COMPLETE_MAX_COUNT = 1000;
export const FEEDBACK_JOB_FAIL_MAX_AGE_SECONDS = 604_800;

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface FeedbackEnqueuer {
  enqueue(submissionId: string): Promise<void>;
}

export interface CreateFeedbackQueueOptions {
  redisUrl: string;
  prefix?: string;
  backoffDelayMs?: number;
}

export interface FeedbackQueue extends FeedbackEnqueuer {
  close(): Promise<void>;
  queue: Queue<SubmissionJobData>;
}

/**
 * Create a BullMQ-backed feedback queue without connecting at import time.
 * Never logs the Redis URL.
 */
export function createFeedbackQueue(options: CreateFeedbackQueueOptions): FeedbackQueue {
  const backoffDelayMs = options.backoffDelayMs ?? FEEDBACK_JOB_BACKOFF_DELAY_MS;
  const queue = new Queue<SubmissionJobData>(FEEDBACK_QUEUE_NAME, {
    connection: {
      url: options.redisUrl,
      // Fail fast on producers instead of buffering commands or retrying forever when Redis is unreachable.
      enableOfflineQueue: false,
      maxRetriesPerRequest: 1,
      retryStrategy: (times: number) => (times >= 3 ? null : 200),
    },
    ...(options.prefix !== undefined ? { prefix: options.prefix } : {}),
  });

  return {
    queue,
    async enqueue(submissionId: string): Promise<void> {
      if (!UUID_REGEX.test(submissionId)) {
        throw new InvalidSubmissionIdError();
      }

      // No custom jobId: duplicate feedback sync jobs are harmless because sync is idempotent.
      await queue.add(
        SYNC_FEEDBACK_JOB_NAME,
        { submissionId },
        {
          attempts: FEEDBACK_JOB_ATTEMPTS,
          backoff: {
            type: 'exponential',
            delay: backoffDelayMs,
          },
          removeOnComplete: {
            age: FEEDBACK_JOB_COMPLETE_MAX_AGE_SECONDS,
            count: FEEDBACK_JOB_COMPLETE_MAX_COUNT,
          },
          removeOnFail: {
            age: FEEDBACK_JOB_FAIL_MAX_AGE_SECONDS,
          },
        },
      );
    },
    async close(): Promise<void> {
      await queue.close();
    },
  };
}
