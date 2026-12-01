import { Worker, type Job } from 'bullmq';
import { SUBMISSION_QUEUE_NAME } from './queue.js';

export interface WorkerLogger {
  info(obj: Record<string, unknown>, msg?: string): void;
  warn(obj: Record<string, unknown>, msg?: string): void;
  error(obj: Record<string, unknown>, msg?: string): void;
}

export type SubmissionProcessor = (data: unknown, attempt: number) => Promise<void>;

export interface CreateSubmissionWorkerOptions {
  redisUrl: string;
  concurrency: number;
  processor: SubmissionProcessor;
  prefix?: string;
  logger?: WorkerLogger;
}

export interface SubmissionWorker {
  close(): Promise<void>;
  worker: Worker<unknown, void>;
}

/**
 * Create a BullMQ-backed submission worker without connecting at import time.
 * Blocking worker connections must set maxRetriesPerRequest: null.
 * Never logs the Redis URL.
 */
export function createSubmissionWorker(options: CreateSubmissionWorkerOptions): SubmissionWorker {
  const worker = new Worker<unknown, void>(
    SUBMISSION_QUEUE_NAME,
    async (job: Job<unknown, void>) => {
      // BullMQ's attemptsMade starts at 0 for the first run; GradingRun.attempt is 1-based.
      const attempt = job.attemptsMade + 1;
      await options.processor(job.data, attempt);
    },
    {
      connection: {
        url: options.redisUrl,
        maxRetriesPerRequest: null,
      },
      concurrency: options.concurrency,
      ...(options.prefix !== undefined ? { prefix: options.prefix } : {}),
    },
  );

  worker.on('error', (err: Error) => {
    options.logger?.error({ errorType: err.name }, 'Submission worker error');
  });

  return {
    worker,
    async close(): Promise<void> {
      // worker.close() with default force=false stops fetching new jobs and waits for active jobs to finish.
      await worker.close();
    },
  };
}
