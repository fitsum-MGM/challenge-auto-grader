import type { Queue } from 'bullmq';

export const WEBHOOK_DELIVERY_KEY_PREFIX = 'delivery:';
export const DEFAULT_WEBHOOK_DELIVERY_TTL_SECONDS = 86_400;

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface WebhookDeliveryReplayStore {
  /**
   * Atomically claim a GitHub delivery ID using SET NX EX.
   * Returns true if this delivery ID has not been seen before, false if it is a duplicate.
   */
  claimDelivery(deliveryId: string): Promise<boolean>;
}

interface RedisSetNxExClient {
  set(
    key: string,
    value: string,
    exFlag: 'EX',
    ttlSeconds: number,
    nxFlag: 'NX',
  ): Promise<'OK' | null>;
}

/**
 * Create a Redis-backed webhook delivery replay store using a BullMQ queue's underlying Redis client.
 * Uses SET delivery:<id> 1 EX <ttlSeconds> NX.
 */
export function createWebhookDeliveryReplayStore<T>(
  queue: Queue<T>,
  ttlSeconds: number = DEFAULT_WEBHOOK_DELIVERY_TTL_SECONDS,
): WebhookDeliveryReplayStore {
  if (!Number.isInteger(ttlSeconds) || ttlSeconds <= 0) {
    throw new Error('Webhook delivery TTL must be a positive integer');
  }

  return {
    async claimDelivery(deliveryId: string): Promise<boolean> {
      if (!UUID_REGEX.test(deliveryId)) {
        throw new Error('Invalid delivery ID: expected UUID');
      }

      const client = (await queue.backend.client) as unknown as RedisSetNxExClient;
      const result = await client.set(
        `${WEBHOOK_DELIVERY_KEY_PREFIX}${deliveryId}`,
        '1',
        'EX',
        ttlSeconds,
        'NX',
      );
      return result === 'OK';
    },
  };
}
