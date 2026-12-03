import { DelayedError, Worker, type Job } from 'bullmq';
import { FEEDBACK_QUEUE_NAME } from './feedback-queue.js';
import type { SubmissionProcessor, WorkerLogger } from './worker.js';

export interface CreateFeedbackWorkerOptions {
  redisUrl: string;
  concurrency: number;
  processor: SubmissionProcessor;
  prefix?: string;
  logger?: WorkerLogger;
  lockDuration?: number;
  stalledInterval?: number;
  maxStalledCount?: number;
}

export interface FeedbackWorker {
  close(): Promise<void>;
  worker: Worker<unknown, void>;
}

/**
 * Create a BullMQ-backed feedback worker without connecting at import time.
 * Blocking worker connections must set maxRetriesPerRequest: null.
 * Never logs the Redis URL.
 */
export function createFeedbackWorker(options: CreateFeedbackWorkerOptions): FeedbackWorker {
  const worker = new Worker<unknown, void>(
    FEEDBACK_QUEUE_NAME,
    async (job: Job<unknown, void>, token?: string) => {
      const attemptsMade = job.attemptsMade;
      const maxAttempts = typeof job.opts.attempts === 'number' ? job.opts.attempts : 1;

      try {
        await options.processor(job.data, attemptsMade + 1, { attemptsMade, maxAttempts });
      } catch (err: unknown) {
        const retryAfterSeconds =
          typeof err === 'object' && err !== null && 'retryAfterSeconds' in err
            ? (err as { retryAfterSeconds?: unknown }).retryAfterSeconds
            : undefined;

        if (
          typeof retryAfterSeconds === 'number' &&
          Number.isFinite(retryAfterSeconds) &&
          retryAfterSeconds > 0 &&
          token !== undefined &&
          attemptsMade + 1 < maxAttempts
        ) {
          await job.moveToDelayed(Date.now() + Math.ceil(retryAfterSeconds * 1000), token);
          throw new DelayedError();
        }
        throw err;
      }
    },
    {
      connection: {
        url: options.redisUrl,
        maxRetriesPerRequest: null,
      },
      concurrency: options.concurrency,
      ...(options.prefix !== undefined ? { prefix: options.prefix } : {}),
      ...(options.lockDuration !== undefined ? { lockDuration: options.lockDuration } : {}),
      ...(options.stalledInterval !== undefined
        ? { stalledInterval: options.stalledInterval }
        : {}),
      ...(options.maxStalledCount !== undefined
        ? { maxStalledCount: options.maxStalledCount }
        : {}),
    },
  );

  worker.on('error', (err: Error) => {
    options.logger?.error({ errorType: err.name }, 'Feedback worker error');
  });

  return {
    worker,
    async close(): Promise<void> {
      await worker.close();
    },
  };
}
