import { randomUUID } from 'node:crypto';
import { createServer } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  GRADE_SUBMISSION_JOB_NAME,
  InvalidSubmissionIdError,
  InvalidTestRedisUrlError,
  SUBMISSION_JOB_ATTEMPTS,
  SUBMISSION_JOB_BACKOFF_DELAY_MS,
  SUBMISSION_JOB_COMPLETE_MAX_AGE_SECONDS,
  SUBMISSION_JOB_COMPLETE_MAX_COUNT,
  SUBMISSION_JOB_FAIL_MAX_AGE_SECONDS,
  assertTestRedisUrl,
  createSubmissionQueue,
  createTestSubmissionQueue,
  type TestSubmissionQueue,
} from './index.js';

async function getClosedLocalPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;
  await new Promise<void>((resolve, reject) =>
    server.close((err) => (err ? reject(err) : resolve())),
  );
  return port;
}

describe('submission queue', () => {
  let testQueue: TestSubmissionQueue;

  beforeAll(() => {
    const redisUrl = assertTestRedisUrl(process.env.TEST_REDIS_URL);
    testQueue = createTestSubmissionQueue(redisUrl);
  });

  beforeEach(async () => {
    await testQueue.cleanup();
  });

  afterAll(async () => {
    await testQueue.cleanup();
    await testQueue.close();
  });

  it('creates exactly one job whose id equals the submission id and data is { submissionId }', async () => {
    const submissionId = randomUUID();

    await testQueue.enqueue(submissionId);

    const jobs = await testQueue.queue.getJobs();
    expect(jobs).toHaveLength(1);
    const job = await testQueue.queue.getJob(submissionId);
    expect(job).toBeDefined();
    expect(job?.id).toBe(submissionId);
    expect(job?.name).toBe(GRADE_SUBMISSION_JOB_NAME);
    expect(job?.data).toEqual({ submissionId });
  });

  it('leaves only one job when enqueueing the same submission id twice', async () => {
    const submissionId = randomUUID();

    await testQueue.enqueue(submissionId);
    await testQueue.enqueue(submissionId);

    const jobs = await testQueue.queue.getJobs();
    expect(jobs).toHaveLength(1);
    expect(jobs[0]?.id).toBe(submissionId);
  });

  it.each([
    ['empty string', ''],
    ['short non-UUID', 'abc'],
    ['SQL-looking string', "'; DROP TABLE submissions; --"],
    ['100-character string', 'a'.repeat(100)],
  ])('rejects non-UUID submission id (%s) without calling Redis', async (_label, invalidId) => {
    const addSpy = vi.spyOn(testQueue.queue, 'add');

    await expect(testQueue.enqueue(invalidId)).rejects.toThrow(InvalidSubmissionIdError);
    expect(addSpy).not.toHaveBeenCalled();

    addSpy.mockRestore();
  });

  it('sets attempts, exponential backoff, and retention options on the stored job', async () => {
    const submissionId = randomUUID();

    await testQueue.enqueue(submissionId);

    const job = await testQueue.queue.getJob(submissionId);
    expect(job).toBeDefined();
    expect(job?.opts.attempts).toBe(SUBMISSION_JOB_ATTEMPTS);
    expect(job?.opts.backoff).toEqual({
      type: 'exponential',
      delay: SUBMISSION_JOB_BACKOFF_DELAY_MS,
    });
    expect(job?.opts.removeOnComplete).toEqual({
      age: SUBMISSION_JOB_COMPLETE_MAX_AGE_SECONDS,
      count: SUBMISSION_JOB_COMPLETE_MAX_COUNT,
    });
    expect(job?.opts.removeOnFail).toEqual({
      age: SUBMISSION_JOB_FAIL_MAX_AGE_SECONDS,
    });
  });

  it('assertTestRedisUrl rejects missing, index 0, and index 1 URLs and accepts index 15', () => {
    expect(() => assertTestRedisUrl(undefined)).toThrow(InvalidTestRedisUrlError);
    expect(() => assertTestRedisUrl('redis://127.0.0.1:6380')).toThrow(InvalidTestRedisUrlError);
    expect(() => assertTestRedisUrl('redis://127.0.0.1:6380/')).toThrow(InvalidTestRedisUrlError);
    expect(() => assertTestRedisUrl('redis://127.0.0.1:6380/0')).toThrow(InvalidTestRedisUrlError);
    expect(() => assertTestRedisUrl('redis://127.0.0.1:6380/1')).toThrow(InvalidTestRedisUrlError);

    const validUrl = 'redis://127.0.0.1:6380/15';
    expect(assertTestRedisUrl(validUrl)).toBe(validUrl);
  });

  it('cleanup deletes only keys under its prefix and leaves foreign keys untouched', async () => {
    const submissionId = randomUUID();
    await testQueue.enqueue(submissionId);

    const client = await testQueue.queue.backend.client;
    const foreignKey = `foreign-prefix-${randomUUID()}:marker`;
    await client.set(foreignKey, 'keep-me');

    try {
      await testQueue.cleanup();

      const [, remainingPrefixedKeys] = await client.scan('0', {
        MATCH: `${testQueue.prefix}:*`,
        COUNT: 100,
      });
      expect(remainingPrefixedKeys).toHaveLength(0);

      const foreignValue = await client.get(foreignKey);
      expect(foreignValue).toBe('keep-me');
    } finally {
      await client.del(foreignKey);
    }
  });

  it('rejects enqueue within 3 seconds when Redis is unreachable without leaking the Redis URL', async () => {
    const closedPort = await getClosedLocalPort();
    const unreachableUrl = `redis://secret-user:secret-pass@127.0.0.1:${closedPort}/15`;
    const unreachableQueue = createSubmissionQueue({ redisUrl: unreachableUrl });

    const startedAt = Date.now();
    let caughtError: unknown;
    try {
      await unreachableQueue.enqueue(randomUUID());
    } catch (err: unknown) {
      caughtError = err;
    } finally {
      await unreachableQueue.close();
    }
    const elapsedMs = Date.now() - startedAt;

    expect(caughtError).toBeInstanceOf(Error);
    expect(elapsedMs).toBeLessThan(3000);
    expect(String(caughtError)).not.toContain(unreachableUrl);
    expect(String(caughtError)).not.toContain('secret-pass');
  });
});
