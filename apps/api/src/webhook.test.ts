import { createHmac } from 'node:crypto';
import type { PrismaClient } from '@grader/db';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { createApp, type AuthLogger } from './app.js';

const WEBHOOK_SECRET = 'webhook-test-secret-at-least-32-chars-long';
const JWT_SECRET = 'webhook-test-jwt-secret-at-least-32-chars';

function signPayload(body: string | Buffer, secret = WEBHOOK_SECRET): string {
  return `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;
}

function createSilentLogger(): AuthLogger {
  return {
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
  };
}

function createCapturingLogger(): {
  logger: AuthLogger;
  entries: Array<{ level: string; obj: Record<string, unknown>; msg?: string }>;
} {
  const entries: Array<{ level: string; obj: Record<string, unknown>; msg?: string }> = [];
  return {
    entries,
    logger: {
      info: (obj, msg) => entries.push({ level: 'info', obj, msg }),
      warn: (obj, msg) => entries.push({ level: 'warn', obj, msg }),
      error: (obj, msg) => entries.push({ level: 'error', obj, msg }),
    },
  };
}

function headersWithoutDate(headers: Record<string, unknown>): Record<string, unknown> {
  const { date: _, ...rest } = headers;
  return rest;
}

describe('POST /webhooks/github', () => {
  it('returns 200 { status: pong } for a validly signed ping event', async () => {
    const app = createApp({
      webhook: { db: {} as PrismaClient, secret: WEBHOOK_SECRET, logger: createSilentLogger() },
    });
    const body = JSON.stringify({ zen: 'Responsive is better than fast.' });
    const sig = signPayload(body);

    const res = await request(app)
      .post('/webhooks/github')
      .set('Content-Type', 'application/json')
      .set('X-GitHub-Event', 'ping')
      .set('X-GitHub-Delivery', '11111111-1111-4111-8111-111111111111')
      .set('X-Hub-Signature-256', sig)
      .send(body);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'pong' });
    expect(res.headers['cache-control']).toBe('no-store');
  });

  it('returns 401 invalid_signature when signature header is missing', async () => {
    const app = createApp({
      webhook: { db: {} as PrismaClient, secret: WEBHOOK_SECRET, logger: createSilentLogger() },
    });

    const res = await request(app)
      .post('/webhooks/github')
      .set('Content-Type', 'application/json')
      .set('X-GitHub-Event', 'ping')
      .send('{"zen":"hello"}');

    expect(res.status).toBe(401);
    expect(res.body).toEqual({ error: 'invalid_signature' });
    expect(res.headers['cache-control']).toBe('no-store');
  });

  it('returns identical 401 status, body, and headers for wrong secret, tampered body, and malformed signature', async () => {
    const app = createApp({
      webhook: { db: {} as PrismaClient, secret: WEBHOOK_SECRET, logger: createSilentLogger() },
    });
    const originalBody = '{"zen":"original"}';

    const wrongSecretRes = await request(app)
      .post('/webhooks/github')
      .set('Content-Type', 'application/json')
      .set('X-GitHub-Event', 'ping')
      .set(
        'X-Hub-Signature-256',
        signPayload(originalBody, 'different-secret-at-least-32-chars-long'),
      )
      .send(originalBody);

    const tamperedBodyRes = await request(app)
      .post('/webhooks/github')
      .set('Content-Type', 'application/json')
      .set('X-GitHub-Event', 'ping')
      .set('X-Hub-Signature-256', signPayload(originalBody))
      .send('{"zen":"tampered"}');

    const malformedSigRes = await request(app)
      .post('/webhooks/github')
      .set('Content-Type', 'application/json')
      .set('X-GitHub-Event', 'ping')
      .set('X-Hub-Signature-256', 'sha256=not-a-valid-hex-digest')
      .send(originalBody);

    for (const res of [wrongSecretRes, tamperedBodyRes, malformedSigRes]) {
      expect(res.status).toBe(401);
      expect(res.body).toEqual({ error: 'invalid_signature' });
      expect(res.headers['cache-control']).toBe('no-store');
    }

    expect(headersWithoutDate(wrongSecretRes.headers)).toEqual(
      headersWithoutDate(tamperedBodyRes.headers),
    );
    expect(headersWithoutDate(wrongSecretRes.headers)).toEqual(
      headersWithoutDate(malformedSigRes.headers),
    );
  });

  it('rejects a signature computed over re-serialized JSON with different whitespace', async () => {
    const app = createApp({
      webhook: { db: {} as PrismaClient, secret: WEBHOOK_SECRET, logger: createSilentLogger() },
    });
    const rawBody = '{  "zen" :  "whitespace matters"  }';
    const reserialized = JSON.stringify(JSON.parse(rawBody));
    const sigOverReserialized = signPayload(reserialized);

    const res = await request(app)
      .post('/webhooks/github')
      .set('Content-Type', 'application/json')
      .set('X-GitHub-Event', 'ping')
      .set('X-Hub-Signature-256', sigOverReserialized)
      .send(rawBody);

    expect(res.status).toBe(401);
    expect(res.body).toEqual({ error: 'invalid_signature' });
  });

  it('returns 415 unsupported_media_type for valid signature with Content-Type text/plain', async () => {
    const app = createApp({
      webhook: { db: {} as PrismaClient, secret: WEBHOOK_SECRET, logger: createSilentLogger() },
    });
    const body = '{"zen":"plain"}';

    const res = await request(app)
      .post('/webhooks/github')
      .set('Content-Type', 'text/plain')
      .set('X-GitHub-Event', 'ping')
      .set('X-Hub-Signature-256', signPayload(body))
      .send(body);

    expect(res.status).toBe(415);
    expect(res.body).toEqual({ error: 'unsupported_media_type' });
  });

  it('returns 400 invalid_payload for valid signature and invalid JSON', async () => {
    const app = createApp({
      webhook: { db: {} as PrismaClient, secret: WEBHOOK_SECRET, logger: createSilentLogger() },
    });
    const body = '{not-valid-json';

    const res = await request(app)
      .post('/webhooks/github')
      .set('Content-Type', 'application/json')
      .set('X-GitHub-Event', 'ping')
      .set('X-Hub-Signature-256', signPayload(body))
      .send(body);

    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: 'invalid_payload' });
  });

  it('returns 413 for a body over 1 MB', async () => {
    const app = createApp({
      webhook: { db: {} as PrismaClient, secret: WEBHOOK_SECRET, logger: createSilentLogger() },
    });
    const oversized = Buffer.alloc(1024 * 1024 + 1, 'a');

    const res = await request(app)
      .post('/webhooks/github')
      .set('Content-Type', 'application/json')
      .set('X-GitHub-Event', 'ping')
      .set('X-Hub-Signature-256', signPayload(oversized))
      .send(oversized);

    expect(res.status).toBe(413);
  });

  it('returns 202 { status: ignored } for a valid signed event other than ping and writes nothing', async () => {
    const findUnique = vi.fn();
    const createAudit = vi.fn();
    const mockDb = {
      user: { findUnique },
      auditLog: { create: createAudit },
    } as unknown as PrismaClient;

    const app = createApp({
      auth: {
        db: mockDb,
        jwtSecret: JWT_SECRET,
        tokenTtlSeconds: 900,
        logger: createSilentLogger(),
      },
      webhook: { db: {} as PrismaClient, secret: WEBHOOK_SECRET, logger: createSilentLogger() },
    });
    const body = JSON.stringify({ action: 'opened', number: 42 });

    const res = await request(app)
      .post('/webhooks/github')
      .set('Content-Type', 'application/json')
      .set('X-GitHub-Event', 'push')
      .set('X-Hub-Signature-256', signPayload(body))
      .send(body);

    expect(res.status).toBe(202);
    expect(res.body).toEqual({ status: 'ignored' });
    expect(findUnique).not.toHaveBeenCalled();
    expect(createAudit).not.toHaveBeenCalled();
  });

  it('never logs the secret, signature header, or body, and sanitizes delivery id', async () => {
    const { logger, entries } = createCapturingLogger();
    const app = createApp({
      webhook: { db: {} as PrismaClient, secret: WEBHOOK_SECRET, logger },
    });
    const secretPayloadMarker = 'super-sensitive-payload-marker-xyz';
    const body = JSON.stringify({ secretField: secretPayloadMarker });
    const validSig = signPayload(body);
    const badSig = 'sha256=deadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef';
    const validUuid = '22222222-2222-4222-8222-222222222222';

    await request(app)
      .post('/webhooks/github')
      .set('Content-Type', 'application/json')
      .set('X-GitHub-Event', 'ping')
      .set('X-GitHub-Delivery', validUuid)
      .set('X-Hub-Signature-256', validSig)
      .send(body);

    await request(app)
      .post('/webhooks/github')
      .set('Content-Type', 'application/json')
      .set('X-GitHub-Event', 'ping')
      .set('X-GitHub-Delivery', 'not-a-uuid-at-all')
      .set('X-Hub-Signature-256', badSig)
      .send(body);

    const serialized = JSON.stringify(entries);
    expect(serialized).not.toContain(WEBHOOK_SECRET);
    expect(serialized).not.toContain(validSig);
    expect(serialized).not.toContain(badSig);
    expect(serialized).not.toContain(secretPayloadMarker);
    expect(serialized).not.toContain('secretField');

    expect(entries).toHaveLength(2);
    expect(entries[0]?.level).toBe('info');
    expect(entries[0]?.obj.deliveryId).toBe(validUuid);
    expect(entries[1]?.level).toBe('warn');
    expect(entries[1]?.obj.deliveryId).toBe('invalid');
  });

  it('keeps POST /auth/login and GET /health working in the same app', async () => {
    const mockDb = {
      user: { findUnique: vi.fn().mockResolvedValue(null) },
      auditLog: { create: vi.fn().mockResolvedValue({}) },
    } as unknown as PrismaClient;

    const app = createApp({
      auth: {
        db: mockDb,
        jwtSecret: JWT_SECRET,
        tokenTtlSeconds: 900,
        logger: createSilentLogger(),
      },
      webhook: { db: {} as PrismaClient, secret: WEBHOOK_SECRET, logger: createSilentLogger() },
    });

    const healthRes = await request(app).get('/health');
    expect(healthRes.status).toBe(200);
    expect(healthRes.body).toEqual({ status: 'ok' });

    const loginRes = await request(app)
      .post('/auth/login')
      .send({ email: 'missing@example.com', password: 'some-password' });
    expect(loginRes.status).toBe(401);
    expect(loginRes.body).toEqual({ error: 'invalid_credentials' });
  });
});
