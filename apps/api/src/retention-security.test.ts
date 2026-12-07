import { signAccessToken } from '@grader/auth';
import {
  assertTestDatabaseUrl,
  createDbClient,
  truncateAllTables,
  type PrismaClient,
} from '@grader/db';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp, type AuthLogger } from './app.js';

const JWT_SECRET = 'retention-security-test-jwt-secret-32-chars';

function createSilentLogger(): AuthLogger {
  return {
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
  };
}

describe('POST /admin/retention/run and API HTTP security hardening', () => {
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

  it('returns 401 when unauthenticated and 403 Forbidden for reviewer role', async () => {
    const reviewer = await db.user.create({
      data: {
        email: 'reviewer-retention@example.com',
        passwordHash: 'hash',
        role: 'reviewer',
      },
    });
    const reviewerToken = await signAccessToken(
      { userId: reviewer.id, role: 'reviewer' },
      JWT_SECRET,
      { expiresInSeconds: 900 },
    );

    const app = createApp({
      auth: {
        db,
        jwtSecret: JWT_SECRET,
        tokenTtlSeconds: 900,
        logger: createSilentLogger(),
      },
      retention: { retentionDays: 90 },
    });

    const unauth = await request(app).post('/admin/retention/run');
    expect(unauth.status).toBe(401);

    const forbidden = await request(app)
      .post('/admin/retention/run')
      .set('Authorization', `Bearer ${reviewerToken}`);
    expect(forbidden.status).toBe(403);
  });

  it('allows admin to trigger retention purge and returns deleted counts', async () => {
    const admin = await db.user.create({
      data: {
        email: 'admin-retention@example.com',
        passwordHash: 'hash',
        role: 'admin',
      },
    });
    const adminToken = await signAccessToken({ userId: admin.id, role: 'admin' }, JWT_SECRET, {
      expiresInSeconds: 900,
    });

    const challenge = await db.challenge.create({
      data: {
        name: 'API Retention Challenge',
        repo: 'org/api-retention',
        runnerType: 'node-crud',
        config: {},
      },
    });
    const candidate = await db.candidate.create({
      data: { githubUsername: 'old-api-candidate' },
    });
    await db.submission.create({
      data: {
        challengeId: challenge.id,
        candidateId: candidate.id,
        prNumber: 10,
        commitSha: 'a'.repeat(40),
        status: 'completed',
        createdAt: new Date(Date.now() - 120 * 24 * 60 * 60 * 1000),
      },
    });

    const app = createApp({
      auth: {
        db,
        jwtSecret: JWT_SECRET,
        tokenTtlSeconds: 900,
        logger: createSilentLogger(),
      },
      retention: { retentionDays: 90 },
    });

    const res = await request(app)
      .post('/admin/retention/run')
      .set('Authorization', `Bearer ${adminToken}`);

    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body).toMatchObject({
      retentionDays: 90,
      deletedSubmissions: 1,
      deletedLogs: 0,
      deletedCandidates: 1,
    });
    expect(typeof (res.body as { cutoffDate: unknown }).cutoffDate).toBe('string');

    expect(await db.submission.count()).toBe(0);
    expect(await db.candidate.count()).toBe(0);
  });

  it('enforces strict CORS_ORIGIN allowlist and HTTP security headers', async () => {
    const app = createApp({
      corsOrigin: 'https://dashboard.example.com',
    });

    const allowedPreflight = await request(app)
      .options('/health')
      .set('Origin', 'https://dashboard.example.com');
    expect(allowedPreflight.status).toBe(204);
    expect(allowedPreflight.headers['access-control-allow-origin']).toBe(
      'https://dashboard.example.com',
    );
    expect(allowedPreflight.headers['vary']).toBe('Origin');

    const deniedPreflight = await request(app)
      .options('/health')
      .set('Origin', 'https://evil.example.com');
    expect(deniedPreflight.status).toBe(403);
    expect(deniedPreflight.headers['access-control-allow-origin']).toBeUndefined();

    const health = await request(app).get('/health').set('Origin', 'https://evil.example.com');
    expect(health.status).toBe(200);
    expect(health.headers['access-control-allow-origin']).toBeUndefined();
    expect(health.headers['x-content-type-options']).toBe('nosniff');
    expect(health.headers['x-frame-options']).toBe('DENY');
    expect(health.headers['referrer-policy']).toBe('no-referrer');
    expect(health.headers['content-security-policy']).toContain("default-src 'none'");
  });
});
