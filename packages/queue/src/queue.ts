import { Queue } from 'bullmq';

export const SUBMISSION_QUEUE_NAME = 'submissions';
export const GRADE_SUBMISSION_JOB_NAME = 'grade-submission';

export const SUBMISSION_JOB_ATTEMPTS = 3;
export const SUBMISSION_JOB_BACKOFF_DELAY_MS = 5000;
export const SUBMISSION_JOB_COMPLETE_MAX_AGE_SECONDS = 86400;
export const SUBMISSION_JOB_COMPLETE_MAX_COUNT = 1000;
export const SUBMISSION_JOB_FAIL_MAX_AGE_SECONDS = 604800;

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Error thrown when a submission ID is not a valid UUID.
 */
export class InvalidSubmissionIdError extends Error {
  constructor() {
    super('Invalid submission ID: expected UUID');
    this.name = 'InvalidSubmissionIdError';
  }
}

export interface SubmissionEnqueuer {
  enqueue(id: string): Promise<void>;
}

export interface SubmissionJobData {
  submissionId: string;
}

export interface CreateSubmissionQueueOptions {
  redisUrl: string;
  prefix?: string;
  backoffDelayMs?: number;
}

export interface SubmissionQueueCounts {
  waiting: number;
  active: number;
  delayed: number;
  completed: number;
  failed: number;
}

export interface SubmissionQueueStatsProvider {
  getSubmissionQueueCounts(): Promise<SubmissionQueueCounts>;
}

export interface SubmissionQueue extends SubmissionEnqueuer, SubmissionQueueStatsProvider {
  getSubmissionJobState(id: string): Promise<string | null>;
  removeSubmissionJob(id: string): Promise<void>;
  close(): Promise<void>;
  queue: Queue<SubmissionJobData>;
}

/**
 * Create a BullMQ-backed submission queue without connecting at import time.
 * Never logs the Redis URL.
 */
export function createSubmissionQueue(options: CreateSubmissionQueueOptions): SubmissionQueue {
  const backoffDelayMs = options.backoffDelayMs ?? SUBMISSION_JOB_BACKOFF_DELAY_MS;
  const queue = new Queue<SubmissionJobData>(SUBMISSION_QUEUE_NAME, {
    connection: {
      url: options.redisUrl,
      // Fail fast on web-server producers instead of buffering commands or retrying forever when Redis is unreachable.
      enableOfflineQueue: false,
      maxRetriesPerRequest: 1,
      retryStrategy: (times: number) => (times >= 3 ? null : 200),
    },
    ...(options.prefix !== undefined ? { prefix: options.prefix } : {}),
  });

  return {
    queue,
    async enqueue(submissionId: string): Promise<void> {
      // Validate attacker-influenced IDs before touching Redis.
      if (!UUID_REGEX.test(submissionId)) {
        throw new InvalidSubmissionIdError();
      }

      await queue.add(
        GRADE_SUBMISSION_JOB_NAME,
        { submissionId },
        {
          jobId: submissionId,
          attempts: SUBMISSION_JOB_ATTEMPTS,
          backoff: {
            type: 'exponential',
            delay: backoffDelayMs,
          },
          removeOnComplete: {
            age: SUBMISSION_JOB_COMPLETE_MAX_AGE_SECONDS,
            count: SUBMISSION_JOB_COMPLETE_MAX_COUNT,
          },
          removeOnFail: {
            age: SUBMISSION_JOB_FAIL_MAX_AGE_SECONDS,
          },
        },
      );
    },
    async getSubmissionJobState(id: string): Promise<string | null> {
      if (!UUID_REGEX.test(id)) {
        throw new InvalidSubmissionIdError();
      }
      const job = await queue.getJob(id);
      if (!job) {
        return null;
      }
      const state = await job.getState();
      return state === 'unknown' ? null : state;
    },
    async removeSubmissionJob(id: string): Promise<void> {
      if (!UUID_REGEX.test(id)) {
        throw new InvalidSubmissionIdError();
      }
      const job = await queue.getJob(id);
      if (job) {
        await job.remove();
      }
    },
    async getSubmissionQueueCounts(): Promise<SubmissionQueueCounts> {
      const counts = await queue.getJobCounts(
        'waiting',
        'active',
        'delayed',
        'completed',
        'failed',
      );
      return {
        waiting: counts.waiting ?? 0,
        active: counts.active ?? 0,
        delayed: counts.delayed ?? 0,
        completed: counts.completed ?? 0,
        failed: counts.failed ?? 0,
      };
    },
    async close(): Promise<void> {
      await queue.close();
    },
  };
}
