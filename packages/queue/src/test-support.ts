import { randomUUID } from 'node:crypto';
import { createFeedbackQueue, type FeedbackQueue } from './feedback-queue.js';
import { createSubmissionQueue, type SubmissionQueue } from './queue.js';

const TEST_REDIS_DB_PATH = '/15';
const SCAN_COUNT = 100;

/**
 * Error thrown when TEST_REDIS_URL is missing, malformed, or does not target database 15.
 */
export class InvalidTestRedisUrlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidTestRedisUrlError';
  }
}

/**
 * Test-only export: validates that a Redis URL explicitly targets database index 15 ("/15").
 * Throws InvalidTestRedisUrlError before any Redis connection is attempted.
 */
export function assertTestRedisUrl(url: string | undefined): string {
  if (!url) {
    throw new InvalidTestRedisUrlError('TEST_REDIS_URL must be set and target database /15');
  }

  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new InvalidTestRedisUrlError('TEST_REDIS_URL is not a valid URL');
  }

  if (parsed.protocol !== 'redis:' && parsed.protocol !== 'rediss:') {
    throw new InvalidTestRedisUrlError('TEST_REDIS_URL must use redis:// or rediss://');
  }

  if (parsed.pathname !== TEST_REDIS_DB_PATH) {
    throw new InvalidTestRedisUrlError(
      `Refusing to run tests against non-test Redis database "${parsed.pathname || '/'}"`,
    );
  }

  return url;
}

export interface TestSubmissionQueue extends SubmissionQueue {
  prefix: string;
  /**
   * Deletes only keys under this test queue's random prefix using SCAN (never KEYS/FLUSHDB/FLUSHALL).
   */
  cleanup(): Promise<void>;
}

/**
 * Test-only export: creates a submission queue isolated under a random per-file prefix
 * on Redis database 15, along with a prefix-scoped SCAN+DEL cleanup helper.
 */
export function createTestSubmissionQueue(redisUrl: string | undefined): TestSubmissionQueue {
  const validatedUrl = assertTestRedisUrl(redisUrl);
  const prefix = `bull-test-${randomUUID()}`;
  const submissionQueue = createSubmissionQueue({ redisUrl: validatedUrl, prefix });

  return {
    ...submissionQueue,
    prefix,
    async cleanup(): Promise<void> {
      const client = await submissionQueue.queue.backend.client;
      const pattern = `${prefix}:*`;
      let cursor = '0';

      do {
        const [nextCursor, keys] = await client.scan(cursor, { MATCH: pattern, COUNT: SCAN_COUNT });
        cursor = nextCursor;
        if (keys.length > 0) {
          await client.del(...keys);
        }
      } while (cursor !== '0');
    },
  };
}

export interface TestFeedbackQueue extends FeedbackQueue {
  prefix: string;
  /**
   * Deletes only keys under this test queue's random prefix using SCAN (never KEYS/FLUSHDB/FLUSHALL).
   */
  cleanup(): Promise<void>;
}

/**
 * Test-only export: creates a feedback queue isolated under a random per-file prefix
 * on Redis database 15, along with a prefix-scoped SCAN+DEL cleanup helper.
 */
export function createTestFeedbackQueue(redisUrl: string | undefined): TestFeedbackQueue {
  const validatedUrl = assertTestRedisUrl(redisUrl);
  const prefix = `bull-test-${randomUUID()}`;
  const feedbackQueue = createFeedbackQueue({ redisUrl: validatedUrl, prefix });

  return {
    ...feedbackQueue,
    prefix,
    async cleanup(): Promise<void> {
      const client = await feedbackQueue.queue.backend.client;
      const pattern = `${prefix}:*`;
      let cursor = '0';

      do {
        const [nextCursor, keys] = await client.scan(cursor, { MATCH: pattern, COUNT: SCAN_COUNT });
        cursor = nextCursor;
        if (keys.length > 0) {
          await client.del(...keys);
        }
      } while (cursor !== '0');
    },
  };
}
