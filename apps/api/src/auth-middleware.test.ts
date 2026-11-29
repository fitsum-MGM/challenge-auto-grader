import { hashPassword, signAccessToken } from '@grader/auth';
import {
  assertTestDatabaseUrl,
  createDbClient,
  truncateAllTables,
  type PrismaClient,
} from '@grader/db';
import express from 'express';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp, createAuthMiddleware, type AuthLogger } from './app.js';

const JWT_SECRET = 'middleware-test-jwt-secret-at-least-32-chars';
const OTHER_SECRET = 'other-middleware-jwt-secret-at-least-32-chars';

function createSilentLogger(): AuthLogger {
  return {
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
  };
}

function toBase64Url(input: string): string {
  return Buffer.from(input, 'utf8').toString('base64url');
}

function buildRoleTestApp(
  db: PrismaClient,
  logger: AuthLogger = createSilentLogger(),
): express.Express {
  const app = express();
  const { requireAuth, requireRole } = createAuthMiddleware({
    db,
    jwtSecret: JWT_SECRET,
    logger,
  });

  app.get('/test/admin-only', requireAuth, requireRole('admin'), (_req, res) => {
    res.status(200).json({ ok: true });
  });

  app.get('/test/reviewer-only', requireAuth, requireRole('reviewer'), (_req, res) => {
    res.status(200).json({ ok: true });
  });

  app.get('/test/both-roles', requireAuth, requireRole('admin', 'reviewer'), (_req, res) => {
    res.status(200).json({ ok: true });
  });

  app.get('/test/no-require-auth', requireRole('reviewer'), (_req, res) => {
    res.status(200).json({ ok: true });
  });

  return app;
}

describe('auth middleware and GET /auth/me', () => {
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

  it('GET /auth/me with a valid token returns 200 with exact keys id, email, role and Cache-Control: no-store', async () => {
    const user = await db.user.create({
      data: {
        email: 'me@example.com',
        passwordHash: await hashPassword('valid-password-123'),
        role: 'reviewer',
      },
    });
    const token = await signAccessToken({ userId: user.id, role: user.role }, JWT_SECRET);

    const app = createApp({
      auth: { db, jwtSecret: JWT_SECRET, tokenTtlSeconds: 900, logger: createSilentLogger() },
    });

    const response = await request(app).get('/auth/me').set('Authorization', `Bearer ${token}`);

    expect(response.status).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(Object.keys(response.body as Record<string, unknown>).sort()).toEqual([
      'email',
      'id',
      'role',
    ]);
    expect(response.body).toEqual({
      id: user.id,
      email: 'me@example.com',
      role: 'reviewer',
    });
    expect(response.body).not.toHaveProperty('passwordHash');
    expect(response.body).not.toHaveProperty('password_hash');
  });

  it('returns 401 unauthorized with WWW-Authenticate: Bearer when Authorization header is missing', async () => {
    const app = createApp({
      auth: { db, jwtSecret: JWT_SECRET, tokenTtlSeconds: 900, logger: createSilentLogger() },
    });

    const response = await request(app).get('/auth/me');

    expect(response.status).toBe(401);
    expect(response.headers['www-authenticate']).toBe('Bearer');
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.body).toEqual({ error: 'unauthorized' });
  });

  it.each([
    { label: 'Basic scheme', header: 'Basic abc' },
    { label: 'Bearer with no token', header: 'Bearer' },
    { label: 'Bearer with extra space-separated part', header: 'Bearer a b' },
    { label: 'empty Authorization header', header: '' },
  ])('returns 401 for malformed header: $label', async ({ header }) => {
    const app = createApp({
      auth: { db, jwtSecret: JWT_SECRET, tokenTtlSeconds: 900, logger: createSilentLogger() },
    });

    const response = await request(app).get('/auth/me').set('Authorization', header);

    expect(response.status).toBe(401);
    expect(response.headers['www-authenticate']).toBe('Bearer');
    expect(response.body).toEqual({ error: 'unauthorized' });
  });

  it('returns 401 when a valid token is passed in the query string instead of the Authorization header', async () => {
    const user = await db.user.create({
      data: {
        email: 'query-token@example.com',
        passwordHash: '!locked-no-login',
        role: 'reviewer',
      },
    });
    const token = await signAccessToken({ userId: user.id, role: user.role }, JWT_SECRET);

    const app = createApp({
      auth: { db, jwtSecret: JWT_SECRET, tokenTtlSeconds: 900, logger: createSilentLogger() },
    });

    const response = await request(app).get('/auth/me').query({ token });

    expect(response.status).toBe(401);
    expect(response.headers['www-authenticate']).toBe('Bearer');
    expect(response.body).toEqual({ error: 'unauthorized' });
  });

  it('accepts a lowercase "bearer <valid token>" scheme and returns 200', async () => {
    const user = await db.user.create({
      data: {
        email: 'lowercase-bearer@example.com',
        passwordHash: '!locked-no-login',
        role: 'admin',
      },
    });
    const token = await signAccessToken({ userId: user.id, role: user.role }, JWT_SECRET);

    const app = createApp({
      auth: { db, jwtSecret: JWT_SECRET, tokenTtlSeconds: 900, logger: createSilentLogger() },
    });

    const response = await request(app).get('/auth/me').set('Authorization', `bearer ${token}`);

    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      id: user.id,
      email: 'lowercase-bearer@example.com',
      role: 'admin',
    });
  });

  it.each<{ label: string; getToken: () => string | Promise<string> }>([
    {
      label: 'garbage token',
      getToken: () => 'not-a-jwt-at-all',
    },
    {
      label: 'token signed with another secret',
      getToken: async () =>
        signAccessToken(
          { userId: '00000000-0000-0000-0000-000000000001', role: 'admin' },
          OTHER_SECRET,
        ),
    },
    {
      label: 'tampered payload',
      getToken: async () => {
        const valid = await signAccessToken(
          { userId: '00000000-0000-0000-0000-000000000001', role: 'reviewer' },
          JWT_SECRET,
        );
        const [header, , signature] = valid.split('.');
        const tamperedPayload = toBase64Url(
          JSON.stringify({
            userId: '00000000-0000-0000-0000-000000000001',
            role: 'admin',
            iss: 'grader-api',
            aud: 'grader-api',
            exp: Math.floor(Date.now() / 1000) + 900,
          }),
        );
        return `${header}.${tamperedPayload}.${signature}`;
      },
    },
    {
      label: 'alg: none token built by hand',
      getToken: () => {
        const header = toBase64Url(JSON.stringify({ alg: 'none', typ: 'JWT' }));
        const payload = toBase64Url(
          JSON.stringify({
            userId: '00000000-0000-0000-0000-000000000001',
            role: 'admin',
            iss: 'grader-api',
            aud: 'grader-api',
            exp: Math.floor(Date.now() / 1000) + 900,
          }),
        );
        return `${header}.${payload}.`;
      },
    },
  ])('returns 401 for invalid token: $label', async ({ getToken }) => {
    const token = await getToken();
    const app = createApp({
      auth: { db, jwtSecret: JWT_SECRET, tokenTtlSeconds: 900, logger: createSilentLogger() },
    });

    const response = await request(app).get('/auth/me').set('Authorization', `Bearer ${token}`);

    expect(response.status).toBe(401);
    expect(response.headers['www-authenticate']).toBe('Bearer');
    expect(response.body).toEqual({ error: 'unauthorized' });
  });

  it('returns 401 for an expired token', async () => {
    const user = await db.user.create({
      data: {
        email: 'expired@example.com',
        passwordHash: '!locked-no-login',
        role: 'reviewer',
      },
    });

    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    const token = await signAccessToken({ userId: user.id, role: user.role }, JWT_SECRET, {
      expiresInSeconds: 1,
    });
    vi.advanceTimersByTime(2000);

    const app = createApp({
      auth: { db, jwtSecret: JWT_SECRET, tokenTtlSeconds: 900, logger: createSilentLogger() },
    });

    const response = await request(app).get('/auth/me').set('Authorization', `Bearer ${token}`);

    expect(response.status).toBe(401);
    expect(response.headers['www-authenticate']).toBe('Bearer');
    expect(response.body).toEqual({ error: 'unauthorized' });
  });

  it('returns 401 for a valid token belonging to a deleted user', async () => {
    const user = await db.user.create({
      data: {
        email: 'deleted@example.com',
        passwordHash: '!locked-no-login',
        role: 'reviewer',
      },
    });
    const token = await signAccessToken({ userId: user.id, role: user.role }, JWT_SECRET);
    await db.user.delete({ where: { id: user.id } });

    const app = createApp({
      auth: { db, jwtSecret: JWT_SECRET, tokenTtlSeconds: 900, logger: createSilentLogger() },
    });

    const response = await request(app).get('/auth/me').set('Authorization', `Bearer ${token}`);

    expect(response.status).toBe(401);
    expect(response.headers['www-authenticate']).toBe('Bearer');
    expect(response.body).toEqual({ error: 'unauthorized' });
  });

  it('returns identical status, body, and WWW-Authenticate header across all 401 failure modes', async () => {
    const deletedUser = await db.user.create({
      data: {
        email: 'compare-deleted@example.com',
        passwordHash: '!locked-no-login',
        role: 'reviewer',
      },
    });
    const deletedToken = await signAccessToken(
      { userId: deletedUser.id, role: deletedUser.role },
      JWT_SECRET,
    );
    await db.user.delete({ where: { id: deletedUser.id } });

    const otherSecretToken = await signAccessToken(
      { userId: deletedUser.id, role: 'admin' },
      OTHER_SECRET,
    );

    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    const expiredToken = await signAccessToken(
      { userId: deletedUser.id, role: 'reviewer' },
      JWT_SECRET,
      { expiresInSeconds: 1 },
    );
    vi.advanceTimersByTime(2000);

    const app = createApp({
      auth: { db, jwtSecret: JWT_SECRET, tokenTtlSeconds: 900, logger: createSilentLogger() },
    });

    const responses = await Promise.all([
      request(app).get('/auth/me'),
      request(app).get('/auth/me').set('Authorization', 'Basic abc'),
      request(app).get('/auth/me').set('Authorization', 'Bearer garbage'),
      request(app).get('/auth/me').set('Authorization', `Bearer ${otherSecretToken}`),
      request(app).get('/auth/me').set('Authorization', `Bearer ${expiredToken}`),
      request(app).get('/auth/me').set('Authorization', `Bearer ${deletedToken}`),
    ]);

    const baseline = responses[0];
    for (const res of responses) {
      expect(res.status).toBe(401);
      expect(res.body).toEqual({ error: 'unauthorized' });
      expect(res.headers['www-authenticate']).toBe('Bearer');
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.status).toBe(baseline.status);
      expect(res.body).toEqual(baseline.body);
      expect(res.headers['www-authenticate']).toBe(baseline.headers['www-authenticate']);
    }
  });

  it('uses the role from the database rather than the role claim in the token', async () => {
    const demotedUser = await db.user.create({
      data: {
        email: 'demoted@example.com',
        passwordHash: '!locked-no-login',
        role: 'admin',
      },
    });
    const adminClaimToken = await signAccessToken(
      { userId: demotedUser.id, role: 'admin' },
      JWT_SECRET,
    );
    await db.user.update({ where: { id: demotedUser.id }, data: { role: 'reviewer' } });

    const promotedUser = await db.user.create({
      data: {
        email: 'promoted@example.com',
        passwordHash: '!locked-no-login',
        role: 'reviewer',
      },
    });
    const reviewerClaimToken = await signAccessToken(
      { userId: promotedUser.id, role: 'reviewer' },
      JWT_SECRET,
    );
    await db.user.update({ where: { id: promotedUser.id }, data: { role: 'admin' } });

    const app = buildRoleTestApp(db);

    const demotedRes = await request(app)
      .get('/test/admin-only')
      .set('Authorization', `Bearer ${adminClaimToken}`);
    expect(demotedRes.status).toBe(403);
    expect(demotedRes.body).toEqual({ error: 'forbidden' });

    const promotedRes = await request(app)
      .get('/test/admin-only')
      .set('Authorization', `Bearer ${reviewerClaimToken}`);
    expect(promotedRes.status).toBe(200);
    expect(promotedRes.body).toEqual({ ok: true });
  });

  it('enforces requireRole for reviewer-only, admin-only, and multi-role routes', async () => {
    const reviewer = await db.user.create({
      data: { email: 'rev@example.com', passwordHash: '!locked-no-login', role: 'reviewer' },
    });
    const admin = await db.user.create({
      data: { email: 'adm@example.com', passwordHash: '!locked-no-login', role: 'admin' },
    });

    const reviewerToken = await signAccessToken(
      { userId: reviewer.id, role: 'reviewer' },
      JWT_SECRET,
    );
    const adminToken = await signAccessToken({ userId: admin.id, role: 'admin' }, JWT_SECRET);

    const app = buildRoleTestApp(db);

    expect(
      (
        await request(app)
          .get('/test/reviewer-only')
          .set('Authorization', `Bearer ${reviewerToken}`)
      ).status,
    ).toBe(200);

    const reviewerOnAdmin = await request(app)
      .get('/test/admin-only')
      .set('Authorization', `Bearer ${reviewerToken}`);
    expect(reviewerOnAdmin.status).toBe(403);
    expect(reviewerOnAdmin.headers['cache-control']).toBe('no-store');
    expect(reviewerOnAdmin.body).toEqual({ error: 'forbidden' });

    expect(
      (await request(app).get('/test/admin-only').set('Authorization', `Bearer ${adminToken}`))
        .status,
    ).toBe(200);

    expect(
      (await request(app).get('/test/both-roles').set('Authorization', `Bearer ${reviewerToken}`))
        .status,
    ).toBe(200);
    expect(
      (await request(app).get('/test/both-roles').set('Authorization', `Bearer ${adminToken}`))
        .status,
    ).toBe(200);
  });

  it('returns 401 when requireRole is used without requireAuth', async () => {
    const app = buildRoleTestApp(db);

    const response = await request(app).get('/test/no-require-auth');

    expect(response.status).toBe(401);
    expect(response.headers['www-authenticate']).toBe('Bearer');
    expect(response.body).toEqual({ error: 'unauthorized' });
  });

  it('returns 500 internal_error and never calls the route handler if the database lookup fails', async () => {
    const token = await signAccessToken(
      { userId: '00000000-0000-0000-0000-000000000001', role: 'admin' },
      JWT_SECRET,
    );

    const failingDb = {
      user: {
        findUnique: vi.fn().mockRejectedValue(new Error('db connection lost')),
      },
    } as unknown as PrismaClient;

    const handlerSpy = vi.fn((_req: express.Request, res: express.Response) => {
      res.status(200).json({ ok: true });
    });

    const app = express();
    const { requireAuth } = createAuthMiddleware({
      db: failingDb,
      jwtSecret: JWT_SECRET,
      logger: createSilentLogger(),
    });
    app.get('/test/protected', requireAuth, handlerSpy);

    const response = await request(app)
      .get('/test/protected')
      .set('Authorization', `Bearer ${token}`);

    expect(response.status).toBe(500);
    expect(response.body).toEqual({ error: 'internal_error' });
    expect(handlerSpy).not.toHaveBeenCalled();
  });

  it('never logs the token, JWT secret, or Authorization header on success or failure', async () => {
    const capturedLogs: string[] = [];
    const capturingLogger: AuthLogger = {
      info: (obj, msg) => capturedLogs.push(JSON.stringify({ level: 'info', obj, msg })),
      warn: (obj, msg) => capturedLogs.push(JSON.stringify({ level: 'warn', obj, msg })),
      error: (obj, msg) => capturedLogs.push(JSON.stringify({ level: 'error', obj, msg })),
    };

    const user = await db.user.create({
      data: {
        email: 'logger-test@example.com',
        passwordHash: '!locked-no-login',
        role: 'reviewer',
      },
    });
    const validToken = await signAccessToken({ userId: user.id, role: 'reviewer' }, JWT_SECRET);
    const badToken = 'invalid-token-value-12345';
    const validAuthHeader = `Bearer ${validToken}`;
    const badAuthHeader = `Bearer ${badToken}`;

    const app = createApp({
      auth: { db, jwtSecret: JWT_SECRET, tokenTtlSeconds: 900, logger: capturingLogger },
    });

    await request(app).get('/auth/me').set('Authorization', validAuthHeader);
    await request(app).get('/auth/me').set('Authorization', badAuthHeader);

    const failingDb = {
      user: {
        findUnique: vi.fn().mockRejectedValue(new Error('db failure')),
      },
    } as unknown as PrismaClient;
    const failingApp = createApp({
      auth: { db: failingDb, jwtSecret: JWT_SECRET, tokenTtlSeconds: 900, logger: capturingLogger },
    });
    await request(failingApp).get('/auth/me').set('Authorization', validAuthHeader);

    const allLogs = capturedLogs.join('\n');
    expect(capturedLogs.length).toBeGreaterThanOrEqual(1);
    expect(allLogs).not.toContain(validToken);
    expect(allLogs).not.toContain(badToken);
    expect(allLogs).not.toContain(JWT_SECRET);
    expect(allLogs).not.toContain(validAuthHeader);
    expect(allLogs).not.toContain(badAuthHeader);
  });

  it('queries user.findUnique with select containing only id, email, and role', async () => {
    const userId = '00000000-0000-0000-0000-000000000042';
    const token = await signAccessToken({ userId, role: 'admin' }, JWT_SECRET);

    const findUnique = vi.fn().mockResolvedValue({
      id: userId,
      email: 'select-check@example.com',
      role: 'admin',
    });
    const fakeDb = {
      user: { findUnique },
    } as unknown as PrismaClient;

    const app = createApp({
      auth: {
        db: fakeDb,
        jwtSecret: JWT_SECRET,
        tokenTtlSeconds: 900,
        logger: createSilentLogger(),
      },
    });

    const response = await request(app).get('/auth/me').set('Authorization', `Bearer ${token}`);

    expect(response.status).toBe(200);
    expect(findUnique).toHaveBeenCalledTimes(1);
    expect(findUnique).toHaveBeenCalledWith({
      where: { id: userId },
      select: { id: true, email: true, role: true },
    });
  });
});
