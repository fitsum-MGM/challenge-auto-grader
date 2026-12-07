import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  WEBHOOK_DELIVERY_KEY_PREFIX,
  assertTestRedisUrl,
  createTestSubmissionQueue,
  createWebhookDeliveryReplayStore,
  type TestSubmissionQueue,
} from './index.js';

describe('webhook delivery replay store', () => {
  let testQueue: TestSubmissionQueue;
  const createdKeys: string[] = [];

  beforeAll(() => {
    const redisUrl = assertTestRedisUrl(process.env.TEST_REDIS_URL);
    testQueue = createTestSubmissionQueue(redisUrl);
  });

  afterAll(async () => {
    if (createdKeys.length > 0) {
      const client = await testQueue.queue.backend.client;
      await client.del(createdKeys);
    }
    await testQueue.cleanup();
    await testQueue.close();
  });

  it('claims a new delivery ID once and rejects duplicate claims with SET NX EX', async () => {
    const store = createWebhookDeliveryReplayStore(testQueue.queue, 86_400);
    const deliveryId = randomUUID();
    const key = `${WEBHOOK_DELIVERY_KEY_PREFIX}${deliveryId}`;
    createdKeys.push(key);

    const first = await store.claimDelivery(deliveryId);
    const second = await store.claimDelivery(deliveryId);

    expect(first).toBe(true);
    expect(second).toBe(false);

    const client = (await testQueue.queue.backend.client) as unknown as {
      ttl(key: string): Promise<number>;
    };
    const ttl = await client.ttl(key);
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(86_400);
  });

  it('rejects non-UUID delivery IDs before touching Redis', async () => {
    const store = createWebhookDeliveryReplayStore(testQueue.queue, 86_400);
    await expect(store.claimDelivery('not-a-uuid')).rejects.toThrow(
      'Invalid delivery ID: expected UUID',
    );
  });
});
