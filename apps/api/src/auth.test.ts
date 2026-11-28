import { hashPassword, verifyAccessToken, verifyPassword } from '@grader/auth';
import {
  assertTestDatabaseUrl,
  createDbClient,
  truncateAllTables,
  type PrismaClient,
} from '@grader/db';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp, type AuthLogger } from './app.js';

const JWT_SECRET = 'integration-test-jwt-secret-at-least-32-chars';
const TOKEN_TTL_SECONDS = 900;

function createSilentLogger(): AuthLogger {
  return {
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
  };
}

describe('POST /auth/login', () => {
  let db: PrismaClient;

  beforeAll(() => {
    const url = assertTestDatabaseUrl(process.env.TEST_DATABASE_URL);
    db = createDbClient(url);
  });

  beforeEach(async () => {
    await truncateAllTables(db);
  });

  afterAll(async () => {
    await db.$disconnect();
  });

  it('returns 200 with a verifiable Bearer token and Cache-Control: no-store on valid login', async () => {
    const email = 'reviewer@example.com';
    const password = 'valid-reviewer-password-123';
    const passwordHash = await hashPassword(password);
    const user = await db.user.create({
      data: { email, passwordHash, role: 'reviewer' },
    });

    const app = createApp({
      auth: {
        db,
        jwtSecret: JWT_SECRET,
        tokenTtlSeconds: TOKEN_TTL_SECONDS,
        logger: createSilentLogger(),
      },
    });

    const response = await request(app).post('/auth/login').send({ email, password });

    expect(response.status).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.body).toEqual({
      accessToken: expect.any(String) as string,
      tokenType: 'Bearer',
      expiresIn: TOKEN_TTL_SECONDS,
    });

    const claims = await verifyAccessToken(
      (response.body as { accessToken: string }).accessToken,
      JWT_SECRET,
    );
    expect(claims).toEqual({ userId: user.id, role: 'reviewer' });
  });

  it('returns 401 invalid_credentials for a wrong password', async () => {
    const email = 'user@example.com';
    const passwordHash = await hashPassword('correct-password-123');
    await db.user.create({
      data: { email, passwordHash, role: 'admin' },
    });

    const app = createApp({
      auth: {
        db,
        jwtSecret: JWT_SECRET,
        tokenTtlSeconds: TOKEN_TTL_SECONDS,
        logger: createSilentLogger(),
      },
    });

    const response = await request(app)
      .post('/auth/login')
      .send({ email, password: 'wrong-password-123' });

    expect(response.status).toBe(401);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.body).toEqual({ error: 'invalid_credentials' });
  });

  it('returns 401 with the exact same status and body for an unknown email as for a wrong password', async () => {
    const email = 'known@example.com';
    const passwordHash = await hashPassword('correct-password-123');
    await db.user.create({
      data: { email, passwordHash, role: 'reviewer' },
    });

    const app = createApp({
      auth: {
        db,
        jwtSecret: JWT_SECRET,
        tokenTtlSeconds: TOKEN_TTL_SECONDS,
        logger: createSilentLogger(),
      },
    });

    const wrongPasswordRes = await request(app)
      .post('/auth/login')
      .send({ email, password: 'wrong-password' });
    const unknownEmailRes = await request(app)
      .post('/auth/login')
      .send({ email: 'unknown@example.com', password: 'wrong-password' });

    expect(unknownEmailRes.status).toBe(401);
    expect(unknownEmailRes.status).toBe(wrongPasswordRes.status);
    expect(unknownEmailRes.body).toEqual(wrongPasswordRes.body);
    expect(unknownEmailRes.headers['cache-control']).toBe('no-store');
  });

  it('prevents a locked placeholder account from logging in with any password', async () => {
    const email = 'locked@example.com';
    await db.user.create({
      data: { email, passwordHash: '!locked-no-login', role: 'reviewer' },
    });

    const app = createApp({
      auth: {
        db,
        jwtSecret: JWT_SECRET,
        tokenTtlSeconds: TOKEN_TTL_SECONDS,
        logger: createSilentLogger(),
      },
    });

    const res1 = await request(app)
      .post('/auth/login')
      .send({ email, password: '!locked-no-login' });
    const res2 = await request(app).post('/auth/login').send({ email, password: 'any-password' });

    expect(res1.status).toBe(401);
    expect(res1.body).toEqual({ error: 'invalid_credentials' });
    expect(res2.status).toBe(401);
    expect(res2.body).toEqual({ error: 'invalid_credentials' });
  });

  it('logs in when the email has different case and surrounding spaces', async () => {
    const password = 'mixed-case-email-password';
    const passwordHash = await hashPassword(password);
    const user = await db.user.create({
      data: { email: 'alice@example.com', passwordHash, role: 'admin' },
    });

    const app = createApp({
      auth: {
        db,
        jwtSecret: JWT_SECRET,
        tokenTtlSeconds: TOKEN_TTL_SECONDS,
        logger: createSilentLogger(),
      },
    });

    const response = await request(app)
      .post('/auth/login')
      .send({ email: '  Alice@Example.COM  ', password });

    expect(response.status).toBe(200);
    const claims = await verifyAccessToken(
      (response.body as { accessToken: string }).accessToken,
      JWT_SECRET,
    );
    expect(claims).toEqual({ userId: user.id, role: 'admin' });
  });

  it.each([
    { label: 'missing email', body: { password: 'password123' } },
    { label: 'missing password', body: { email: 'user@example.com' } },
    { label: 'empty password', body: { email: 'user@example.com', password: '' } },
    { label: 'non-string email', body: { email: 12345, password: 'password123' } },
    { label: 'non-string password', body: { email: 'user@example.com', password: 12345 } },
    { label: 'bad email format', body: { email: 'not-an-email', password: 'password123' } },
    {
      label: 'password of 1025 characters',
      body: { email: 'user@example.com', password: 'a'.repeat(1025) },
    },
  ])('returns 400 invalid_request for $label', async ({ body }) => {
    const app = createApp({
      auth: {
        db,
        jwtSecret: JWT_SECRET,
        tokenTtlSeconds: TOKEN_TTL_SECONDS,
        logger: createSilentLogger(),
      },
    });

    const response = await request(app).post('/auth/login').send(body);

    expect(response.status).toBe(400);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.body).toEqual({ error: 'invalid_request' });
  });

  it('returns 400 invalid_request for malformed JSON', async () => {
    const app = createApp({
      auth: {
        db,
        jwtSecret: JWT_SECRET,
        tokenTtlSeconds: TOKEN_TTL_SECONDS,
        logger: createSilentLogger(),
      },
    });

    const response = await request(app)
      .post('/auth/login')
      .set('Content-Type', 'application/json')
      .send('{"email": "user@example.com",');

    expect(response.status).toBe(400);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.body).toEqual({ error: 'invalid_request' });
  });

  it('returns 413 for a body over 10 kB', async () => {
    const app = createApp({
      auth: {
        db,
        jwtSecret: JWT_SECRET,
        tokenTtlSeconds: TOKEN_TTL_SECONDS,
        logger: createSilentLogger(),
      },
    });

    const oversizedBody = JSON.stringify({
      email: 'user@example.com',
      password: 'p'.repeat(11 * 1024),
    });

    const response = await request(app)
      .post('/auth/login')
      .set('Content-Type', 'application/json')
      .send(oversizedBody);

    expect(response.status).toBe(413);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.body).toEqual({ error: 'invalid_request' });
  });

  it('writes audit_log rows for success, known-user failure, and unknown-account failure without storing email or password', async () => {
    const email = 'audit-target@example.com';
    const password = 'super-secret-password-123';
    const wrongPassword = 'wrong-secret-password-456';
    const unknownEmail = 'nobody@example.com';

    const user = await db.user.create({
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
        tokenTtlSeconds: TOKEN_TTL_SECONDS,
        logger: createSilentLogger(),
      },
    });

    await request(app).post('/auth/login').send({ email, password });
    await request(app).post('/auth/login').send({ email, password: wrongPassword });
    await request(app).post('/auth/login').send({ email: unknownEmail, password: wrongPassword });

    const rows = await db.auditLog.findMany({ orderBy: { createdAt: 'asc' } });
    expect(rows).toHaveLength(3);

    expect(rows[0]).toMatchObject({
      userId: user.id,
      action: 'auth.login.success',
      target: user.id,
    });
    expect(rows[1]).toMatchObject({
      userId: user.id,
      action: 'auth.login.failure',
      target: user.id,
    });
    expect(rows[2]).toMatchObject({
      userId: null,
      action: 'auth.login.failure',
      target: 'unknown-account',
    });

    const serializedRows = JSON.stringify(rows);
    expect(serializedRows).not.toContain(password);
    expect(serializedRows).not.toContain(wrongPassword);
    expect(serializedRows).not.toContain(email);
    expect(serializedRows).not.toContain(unknownEmail);
  });

  it('returns 500 with no token when the audit_log write fails', async () => {
    const email = 'audit-fail@example.com';
    const password = 'valid-password-123';
    const passwordHash = await hashPassword(password);
    await db.user.create({
      data: { email, passwordHash, role: 'admin' },
    });

    const failingDb = {
      user: db.user,
      auditLog: {
        create: vi.fn().mockRejectedValue(new Error('audit write failed')),
      },
    } as unknown as PrismaClient;

    const app = createApp({
      auth: {
        db: failingDb,
        jwtSecret: JWT_SECRET,
        tokenTtlSeconds: TOKEN_TTL_SECONDS,
        logger: createSilentLogger(),
      },
    });

    const response = await request(app).post('/auth/login').send({ email, password });

    expect(response.status).toBe(500);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.body).toEqual({ error: 'internal_error' });
    expect(response.body).not.toHaveProperty('accessToken');
  });

  it('calls the injected verifyPassword exactly once for an unknown email', async () => {
    const verifySpy = vi.fn(verifyPassword);

    const app = createApp({
      auth: {
        db,
        jwtSecret: JWT_SECRET,
        tokenTtlSeconds: TOKEN_TTL_SECONDS,
        logger: createSilentLogger(),
        verifyPassword: verifySpy,
      },
    });

    const response = await request(app)
      .post('/auth/login')
      .send({ email: 'missing@example.com', password: 'some-password' });

    expect(response.status).toBe(401);
    expect(verifySpy).toHaveBeenCalledTimes(1);
  });

  it('never logs the password, token, JWT secret, or email on success or failure', async () => {
    const capturedLogs: string[] = [];
    const capturingLogger: AuthLogger = {
      info: (obj, msg) => capturedLogs.push(JSON.stringify({ level: 'info', obj, msg })),
      warn: (obj, msg) => capturedLogs.push(JSON.stringify({ level: 'warn', obj, msg })),
      error: (obj, msg) => capturedLogs.push(JSON.stringify({ level: 'error', obj, msg })),
    };

    const email = 'log-check@example.com';
    const password = 'secret-password-never-log';
    const wrongPassword = 'wrong-password-never-log';
    const unknownEmail = 'unknown-log-check@example.com';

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
        tokenTtlSeconds: TOKEN_TTL_SECONDS,
        logger: capturingLogger,
      },
    });

    const successRes = await request(app).post('/auth/login').send({ email, password });
    await request(app).post('/auth/login').send({ email, password: wrongPassword });
    await request(app).post('/auth/login').send({ email: unknownEmail, password: wrongPassword });

    const token = (successRes.body as { accessToken: string }).accessToken;
    const allLogs = capturedLogs.join('\n');

    expect(capturedLogs.length).toBeGreaterThanOrEqual(3);
    expect(allLogs).not.toContain(password);
    expect(allLogs).not.toContain(wrongPassword);
    expect(allLogs).not.toContain(token);
    expect(allLogs).not.toContain(JWT_SECRET);
    expect(allLogs).not.toContain(email);
    expect(allLogs).not.toContain(unknownEmail);
  });

  it('keeps unrelated routes working: GET /health returns 200', async () => {
    const app = createApp({
      auth: {
        db,
        jwtSecret: JWT_SECRET,
        tokenTtlSeconds: TOKEN_TTL_SECONDS,
        logger: createSilentLogger(),
      },
    });

    const response = await request(app).get('/health');

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ status: 'ok' });
  });
});
