import { createHmac, randomUUID } from 'node:crypto';
import type { PrismaClient } from '@grader/db';
import type { SubmissionEnqueuer, WebhookDeliveryReplayStore } from '@grader/queue';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { createApp, type AuthLogger } from './app.js';

const WEBHOOK_SECRET = 'webhook-replay-test-secret-at-least-32-chars';

function signPayload(body: string, secret = WEBHOOK_SECRET): string {
  return `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;
}

function createSilentLogger(): AuthLogger {
  return {
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
  };
}

function createInMemoryReplayStore(): WebhookDeliveryReplayStore {
  const seen = new Set<string>();
  return {
    claimDelivery(deliveryId: string): Promise<boolean> {
      if (seen.has(deliveryId)) {
        return Promise.resolve(false);
      }
      seen.add(deliveryId);
      return Promise.resolve(true);
    },
  };
}

describe('POST /webhooks/github replay protection and rate limiting', () => {
  it('returns 200 { status: duplicate_delivery } on replayed X-GitHub-Delivery without re-enqueueing', async () => {
    const replayStore = createInMemoryReplayStore();
    const enqueueMock = vi.fn<SubmissionEnqueuer['enqueue']>().mockResolvedValue(undefined);
    const app = createApp({
      webhook: {
        db: {} as PrismaClient,
        secret: WEBHOOK_SECRET,
        logger: createSilentLogger(),
        queue: { enqueue: enqueueMock },
        replayStore,
      },
    });

    const deliveryId = randomUUID();
    const body = JSON.stringify({ zen: 'Keep it logically awesome.' });
    const sig = signPayload(body);

    const first = await request(app)
      .post('/webhooks/github')
      .set('Content-Type', 'application/json')
      .set('X-GitHub-Event', 'ping')
      .set('X-GitHub-Delivery', deliveryId)
      .set('X-Hub-Signature-256', sig)
      .send(body);

    expect(first.status).toBe(200);
    expect(first.body).toEqual({ status: 'pong' });

    const second = await request(app)
      .post('/webhooks/github')
      .set('Content-Type', 'application/json')
      .set('X-GitHub-Event', 'ping')
      .set('X-GitHub-Delivery', deliveryId)
      .set('X-Hub-Signature-256', sig)
      .send(body);

    expect(second.status).toBe(200);
    expect(second.body).toEqual({ status: 'duplicate_delivery' });
    expect(second.headers['cache-control']).toBe('no-store');
    expect(enqueueMock).not.toHaveBeenCalled();
  });

  it('verifies HMAC signature before checking replay store so forged requests cannot poison a delivery ID', async () => {
    const replayStore = createInMemoryReplayStore();
    const claimSpy = vi.spyOn(replayStore, 'claimDelivery');
    const app = createApp({
      webhook: {
        db: {} as PrismaClient,
        secret: WEBHOOK_SECRET,
        logger: createSilentLogger(),
        replayStore,
      },
    });

    const deliveryId = randomUUID();
    const body = JSON.stringify({ zen: 'Signature first.' });

    const forged = await request(app)
      .post('/webhooks/github')
      .set('Content-Type', 'application/json')
      .set('X-GitHub-Event', 'ping')
      .set('X-GitHub-Delivery', deliveryId)
      .set(
        'X-Hub-Signature-256',
        'sha256=0000000000000000000000000000000000000000000000000000000000000000',
      )
      .send(body);

    expect(forged.status).toBe(401);
    expect(claimSpy).not.toHaveBeenCalled();

    const legitimate = await request(app)
      .post('/webhooks/github')
      .set('Content-Type', 'application/json')
      .set('X-GitHub-Event', 'ping')
      .set('X-GitHub-Delivery', deliveryId)
      .set('X-Hub-Signature-256', signPayload(body))
      .send(body);

    expect(legitimate.status).toBe(200);
    expect(legitimate.body).toEqual({ status: 'pong' });
    expect(claimSpy).toHaveBeenCalledTimes(1);
  });

  it('rejects validly signed requests with missing or invalid X-GitHub-Delivery when replayStore is enabled', async () => {
    const replayStore = createInMemoryReplayStore();
    const app = createApp({
      webhook: {
        db: {} as PrismaClient,
        secret: WEBHOOK_SECRET,
        logger: createSilentLogger(),
        replayStore,
      },
    });

    const body = JSON.stringify({ zen: 'Need delivery id.' });
    const res = await request(app)
      .post('/webhooks/github')
      .set('Content-Type', 'application/json')
      .set('X-GitHub-Event', 'ping')
      .set('X-GitHub-Delivery', 'not-a-uuid')
      .set('X-Hub-Signature-256', signPayload(body))
      .send(body);

    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: 'invalid_delivery_id' });
  });

  it('returns 500 internal_error when replayStore throws', async () => {
    const app = createApp({
      webhook: {
        db: {} as PrismaClient,
        secret: WEBHOOK_SECRET,
        logger: createSilentLogger(),
        replayStore: {
          claimDelivery: vi.fn().mockRejectedValue(new Error('Redis unavailable')),
        },
      },
    });

    const body = JSON.stringify({ zen: 'Redis down.' });
    const res = await request(app)
      .post('/webhooks/github')
      .set('Content-Type', 'application/json')
      .set('X-GitHub-Event', 'ping')
      .set('X-GitHub-Delivery', randomUUID())
      .set('X-Hub-Signature-256', signPayload(body))
      .send(body);

    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: 'internal_error' });
  });

  it('rate-limits POST /webhooks/github with 429 too_many_requests and Retry-After', async () => {
    const app = createApp({
      webhook: {
        db: {} as PrismaClient,
        secret: WEBHOOK_SECRET,
        logger: createSilentLogger(),
        rateLimit: { max: 2, windowSeconds: 60 },
      },
    });

    const body = JSON.stringify({ zen: 'Rate limit test.' });
    const sig = signPayload(body);

    for (let i = 0; i < 2; i += 1) {
      const res = await request(app)
        .post('/webhooks/github')
        .set('Content-Type', 'application/json')
        .set('X-GitHub-Event', 'ping')
        .set('X-GitHub-Delivery', randomUUID())
        .set('X-Hub-Signature-256', sig)
        .send(body);
      expect(res.status).toBe(200);
    }

    const blocked = await request(app)
      .post('/webhooks/github')
      .set('Content-Type', 'application/json')
      .set('X-GitHub-Event', 'ping')
      .set('X-GitHub-Delivery', randomUUID())
      .set('X-Hub-Signature-256', sig)
      .send(body);

    expect(blocked.status).toBe(429);
    expect(blocked.headers['cache-control']).toBe('no-store');
    expect(blocked.headers['retry-after']).toMatch(/^\d+$/);
    expect(blocked.body).toEqual({ error: 'too_many_requests' });
  });
});
