import { hashPassword, verifyPassword } from '@grader/auth';
import {
  assertTestDatabaseUrl,
  createDbClient,
  truncateAllTables,
  type PrismaClient,
} from '@grader/db';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp, type AuthLogger } from './app.js';

const JWT_SECRET = 'security-test-jwt-secret-at-least-32-chars';

function createSilentLogger(): AuthLogger {
  return {
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
  };
}

describe('login rate limiting and security headers', () => {
  let db: PrismaClient;

  beforeAll(() => {
    const url = assertTestDatabaseUrl(process.env.TEST_DATABASE_URL);
    db = createDbClient(url);
  });

  beforeEach(async () => {
    await truncateAllTables(db);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  afterAll(async () => {
    await db.$disconnect();
  });

  it('allows 3 failed logins (401) and blocks the 4th with 429 too_many_requests and numeric Retry-After', async () => {
    const email = 'limit-test@example.com';
    await db.user.create({
      data: {
        email,
        passwordHash: await hashPassword('correct-password-123'),
        role: 'reviewer',
      },
    });

    const app = createApp({
      auth: {
        db,
        jwtSecret: JWT_SECRET,
        tokenTtlSeconds: 900,
        logger: createSilentLogger(),
        rateLimit: { max: 3, windowSeconds: 60 },
      },
    });

    for (let i = 0; i < 3; i += 1) {
      const res = await request(app)
        .post('/auth/login')
        .send({ email, password: 'wrong-password' });
      expect(res.status).toBe(401);
    }

    const blocked = await request(app)
      .post('/auth/login')
      .send({ email, password: 'wrong-password' });

    expect(blocked.status).toBe(429);
    expect(blocked.headers['cache-control']).toBe('no-store');
    expect(blocked.headers['retry-after']).toMatch(/^\d+$/);
    expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(0);
    expect(blocked.body).toEqual({ error: 'too_many_requests' });
  });

  it('blocks a request with the correct password while limited and does not call verifyPassword', async () => {
    const email = 'correct-while-limited@example.com';
    const password = 'correct-password-123';
    await db.user.create({
      data: {
        email,
        passwordHash: await hashPassword(password),
        role: 'reviewer',
      },
    });

    const verifySpy = vi.fn(verifyPassword);
    const app = createApp({
      auth: {
        db,
        jwtSecret: JWT_SECRET,
        tokenTtlSeconds: 900,
        logger: createSilentLogger(),
        verifyPassword: verifySpy,
        rateLimit: { max: 3, windowSeconds: 60 },
      },
    });

    for (let i = 0; i < 3; i += 1) {
      await request(app).post('/auth/login').send({ email, password: 'wrong-password' });
    }
    const callsBeforeBlock = verifySpy.mock.calls.length;

    const blocked = await request(app).post('/auth/login').send({ email, password });

    expect(blocked.status).toBe(429);
    expect(blocked.body).toEqual({ error: 'too_many_requests' });
    expect(verifySpy).toHaveBeenCalledTimes(callsBeforeBlock);
  });

  it('writes no audit_log rows for blocked requests', async () => {
    const email = 'no-audit-on-429@example.com';
    await db.user.create({
      data: {
        email,
        passwordHash: await hashPassword('correct-password-123'),
        role: 'reviewer',
      },
    });

    const app = createApp({
      auth: {
        db,
        jwtSecret: JWT_SECRET,
        tokenTtlSeconds: 900,
        logger: createSilentLogger(),
        rateLimit: { max: 3, windowSeconds: 60 },
      },
    });

    for (let i = 0; i < 3; i += 1) {
      await request(app).post('/auth/login').send({ email, password: 'wrong-password' });
    }
    const auditCountBefore = await db.auditLog.count();

    const blocked = await request(app)
      .post('/auth/login')
      .send({ email, password: 'wrong-password' });

    expect(blocked.status).toBe(429);
    expect(await db.auditLog.count()).toBe(auditCountBefore);
  });

  it('does not count successful logins toward the failure limit', async () => {
    const email = 'success-no-count@example.com';
    const password = 'correct-password-123';
    await db.user.create({
      data: {
        email,
        passwordHash: await hashPassword(password),
        role: 'admin',
      },
    });

    const app = createApp({
      auth: {
        db,
        jwtSecret: JWT_SECRET,
        tokenTtlSeconds: 900,
        logger: createSilentLogger(),
        rateLimit: { max: 3, windowSeconds: 60 },
      },
    });

    for (let i = 0; i < 5; i += 1) {
      const res = await request(app).post('/auth/login').send({ email, password });
      expect(res.status).toBe(200);
    }
  });

  it('allows attempts again after the rate-limit window expires', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));

    const email = 'window-reset@example.com';
    await db.user.create({
      data: {
        email,
        passwordHash: await hashPassword('correct-password-123'),
        role: 'reviewer',
      },
    });

    const app = createApp({
      auth: {
        db,
        jwtSecret: JWT_SECRET,
        tokenTtlSeconds: 900,
        logger: createSilentLogger(),
        rateLimit: { max: 2, windowSeconds: 1 },
      },
    });

    expect((await request(app).post('/auth/login').send({ email, password: 'wrong' })).status).toBe(
      401,
    );
    expect((await request(app).post('/auth/login').send({ email, password: 'wrong' })).status).toBe(
      401,
    );
    expect((await request(app).post('/auth/login').send({ email, password: 'wrong' })).status).toBe(
      429,
    );

    vi.advanceTimersByTime(1100);

    const afterWindow = await request(app).post('/auth/login').send({ email, password: 'wrong' });
    expect(afterWindow.status).toBe(401);
  });

  it('limits per account across different client IPs when trust proxy is enabled, without blocking other accounts', async () => {
    const targetEmail = 'targeted-account@example.com';
    const otherEmail = 'other-account@example.com';

    await db.user.create({
      data: {
        email: targetEmail,
        passwordHash: await hashPassword('correct-password-123'),
        role: 'reviewer',
      },
    });
    await db.user.create({
      data: {
        email: otherEmail,
        passwordHash: await hashPassword('correct-password-123'),
        role: 'reviewer',
      },
    });

    const app = createApp({
      auth: {
        db,
        jwtSecret: JWT_SECRET,
        tokenTtlSeconds: 900,
        logger: createSilentLogger(),
        rateLimit: { max: 3, windowSeconds: 60, trustProxy: 1 },
      },
    });

    for (let i = 1; i <= 3; i += 1) {
      const res = await request(app)
        .post('/auth/login')
        .set('X-Forwarded-For', `203.0.113.${i}`)
        .send({ email: targetEmail, password: 'wrong' });
      expect(res.status).toBe(401);
    }

    const blockedTarget = await request(app)
      .post('/auth/login')
      .set('X-Forwarded-For', '203.0.113.99')
      .send({ email: targetEmail, password: 'wrong' });
    expect(blockedTarget.status).toBe(429);
    expect(blockedTarget.body).toEqual({ error: 'too_many_requests' });

    const freshOther = await request(app)
      .post('/auth/login')
      .set('X-Forwarded-For', '203.0.113.100')
      .send({ email: otherEmail, password: 'wrong' });
    expect(freshOther.status).toBe(401);
  });

  it('returns identical 429 responses for a known email and an unknown email', async () => {
    const knownEmail = 'known-429@example.com';
    await db.user.create({
      data: {
        email: knownEmail,
        passwordHash: await hashPassword('correct-password-123'),
        role: 'reviewer',
      },
    });

    const knownApp = createApp({
      auth: {
        db,
        jwtSecret: JWT_SECRET,
        tokenTtlSeconds: 900,
        logger: createSilentLogger(),
        rateLimit: { max: 2, windowSeconds: 60 },
      },
    });
    const unknownApp = createApp({
      auth: {
        db,
        jwtSecret: JWT_SECRET,
        tokenTtlSeconds: 900,
        logger: createSilentLogger(),
        rateLimit: { max: 2, windowSeconds: 60 },
      },
    });

    for (let i = 0; i < 2; i += 1) {
      await request(knownApp).post('/auth/login').send({ email: knownEmail, password: 'wrong' });
      await request(unknownApp)
        .post('/auth/login')
        .send({ email: 'unknown-429@example.com', password: 'wrong' });
    }

    const known429 = await request(knownApp)
      .post('/auth/login')
      .send({ email: knownEmail, password: 'wrong' });
    const unknown429 = await request(unknownApp)
      .post('/auth/login')
      .send({ email: 'unknown-429@example.com', password: 'wrong' });

    expect(known429.status).toBe(429);
    expect(unknown429.status).toBe(429);
    expect(known429.body).toEqual({ error: 'too_many_requests' });
    expect(unknown429.body).toEqual(known429.body);
    expect(known429.headers['cache-control']).toBe('no-store');
    expect(unknown429.headers['cache-control']).toBe('no-store');
    expect(known429.headers['retry-after']).toMatch(/^\d+$/);
    expect(unknown429.headers['retry-after']).toMatch(/^\d+$/);
  });

  it('ignores X-Forwarded-For when trust proxy defaults to false and blocks the 4th request', async () => {
    const email = 'trust-proxy-default@example.com';
    await db.user.create({
      data: {
        email,
        passwordHash: await hashPassword('correct-password-123'),
        role: 'reviewer',
      },
    });

    const app = createApp({
      auth: {
        db,
        jwtSecret: JWT_SECRET,
        tokenTtlSeconds: 900,
        logger: createSilentLogger(),
        rateLimit: { max: 3, windowSeconds: 60 },
      },
    });

    for (let i = 1; i <= 3; i += 1) {
      const res = await request(app)
        .post('/auth/login')
        .set('X-Forwarded-For', `198.51.100.${i}`)
        .send({ email: `user${i}@example.com`, password: 'wrong' });
      expect(res.status).toBe(401);
    }

    const fourth = await request(app)
      .post('/auth/login')
      .set('X-Forwarded-For', '198.51.100.99')
      .send({ email: 'user4@example.com', password: 'wrong' });
    expect(fourth.status).toBe(429);
  });

  it('logs a warn line for a blocked request without leaking email, password, or token', async () => {
    const warnLogs: string[] = [];
    const capturingLogger: AuthLogger = {
      info: () => undefined,
      warn: (obj, msg) => warnLogs.push(JSON.stringify({ obj, msg })),
      error: () => undefined,
    };

    const email = 'warn-log-check@example.com';
    const password = 'secret-password-in-blocked-req';
    await db.user.create({
      data: {
        email,
        passwordHash: await hashPassword(password),
        role: 'reviewer',
      },
    });

    const app = createApp({
      auth: {
        db,
        jwtSecret: JWT_SECRET,
        tokenTtlSeconds: 900,
        logger: capturingLogger,
        rateLimit: { max: 1, windowSeconds: 60 },
      },
    });

    const okRes = await request(app).post('/auth/login').send({ email, password });
    const token = (okRes.body as { accessToken: string }).accessToken;

    await request(app).post('/auth/login').send({ email, password: 'wrong-password-1' });
    const blocked = await request(app).post('/auth/login').send({ email, password });
    expect(blocked.status).toBe(429);

    const rateLimitedWarn = warnLogs.find((entry) => entry.includes('rate_limited'));
    expect(rateLimitedWarn).toBeDefined();
    expect(rateLimitedWarn).not.toContain(email);
    expect(rateLimitedWarn).not.toContain(password);
    expect(rateLimitedWarn).not.toContain(token);
  });

  it('omits x-powered-by and sets security headers on normal responses, 404, and /health', async () => {
    const email = 'headers-check@example.com';
    const password = 'correct-password-123';
    await db.user.create({
      data: {
        email,
        passwordHash: await hashPassword(password),
        role: 'reviewer',
      },
    });

    const app = createApp({
      auth: {
        db,
        jwtSecret: JWT_SECRET,
        tokenTtlSeconds: 900,
        logger: createSilentLogger(),
      },
    });

    const healthRes = await request(app).get('/health');
    const notFoundRes = await request(app).get('/does-not-exist');
    const loginRes = await request(app).post('/auth/login').send({ email, password });

    for (const res of [healthRes, notFoundRes, loginRes]) {
      expect(res.headers['x-powered-by']).toBeUndefined();
      expect(res.headers['x-content-type-options']).toBe('nosniff');
      expect(res.headers['referrer-policy']).toBe('no-referrer');
      expect(res.headers['x-frame-options']).toBe('DENY');
      expect(res.headers['content-security-policy']).toContain("default-src 'none'");
    }

    expect(healthRes.headers['content-security-policy']).toContain("frame-ancestors 'none'");
    expect(loginRes.headers['content-security-policy']).toContain("frame-ancestors 'none'");
  });

  it('groups different addresses from the same IPv6 /64 into one client bucket and returns 429 on the 4th failure', async () => {
    const app = createApp({
      auth: {
        db,
        jwtSecret: JWT_SECRET,
        tokenTtlSeconds: 900,
        logger: createSilentLogger(),
        rateLimit: { max: 3, windowSeconds: 60, trustProxy: 1 },
      },
    });

    const ipv6Addresses = [
      '2001:db8:abcd:0012::1',
      '2001:db8:abcd:0012::2',
      '2001:db8:abcd:0012::3',
    ];

    for (let i = 0; i < ipv6Addresses.length; i += 1) {
      const res = await request(app)
        .post('/auth/login')
        .set('X-Forwarded-For', ipv6Addresses[i])
        .send({ email: `ipv6-user-${i}@example.com`, password: 'wrong-password' });
      expect(res.status).toBe(401);
    }

    const fourth = await request(app)
      .post('/auth/login')
      .set('X-Forwarded-For', '2001:db8:abcd:0012:ffff::99')
      .send({ email: 'ipv6-user-3@example.com', password: 'wrong-password' });

    expect(fourth.status).toBe(429);
    expect(fourth.body).toEqual({ error: 'too_many_requests' });
  });
});
