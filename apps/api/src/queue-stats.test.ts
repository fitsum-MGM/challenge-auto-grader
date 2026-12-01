import { randomUUID } from 'node:crypto';
import { createServer } from 'node:net';
import { hashPassword } from '@grader/auth';
import {
  assertTestDatabaseUrl,
  createDbClient,
  truncateAllTables,
  UserRole,
  type PrismaClient,
} from '@grader/db';
import {
  assertTestRedisUrl,
  createSubmissionQueue,
  createTestSubmissionQueue,
  type TestSubmissionQueue,
} from '@grader/queue';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp, type AuthLogger } from './app.js';

const JWT_SECRET = 'queue-stats-test-jwt-secret-at-least-32-chars';
const UUID_FINDER = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

function createSilentLogger(): AuthLogger {
  return {
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
  };
}

describe('GET /queue/stats', () => {
  let db: PrismaClient;
  let testQueue: TestSubmissionQueue;

  beforeAll(() => {
    const dbUrl = assertTestDatabaseUrl(process.env.TEST_DATABASE_URL);
    db = createDbClient(dbUrl);

    const redisUrl = assertTestRedisUrl(process.env.TEST_REDIS_URL);
    testQueue = createTestSubmissionQueue(redisUrl);
  });

  beforeEach(async () => {
    await truncateAllTables(db);
    await testQueue.cleanup();
  });

  afterAll(async () => {
    await testQueue.cleanup();
    await testQueue.close();
    await db.$disconnect();
  });

  async function loginReviewer(app: ReturnType<typeof createApp>): Promise<string> {
    const password = 'ReviewerPassword123!';
    const passwordHash = await hashPassword(password);
    await db.user.create({
      data: {
        email: 'reviewer-stats@example.com',
        passwordHash,
        role: UserRole.reviewer,
      },
    });

    const loginRes = await request(app)
      .post('/auth/login')
      .send({ email: 'reviewer-stats@example.com', password });
    expect(loginRes.status).toBe(200);
    return (loginRes.body as { accessToken: string }).accessToken;
  }

  it('requires authentication and returns exact queue and submission counts with no UUIDs', async () => {
    const app = createApp({
      auth: {
        db,
        jwtSecret: JWT_SECRET,
        tokenTtlSeconds: 900,
        logger: createSilentLogger(),
      },
      queueStats: testQueue,
    });

    const unauthRes = await request(app).get('/queue/stats');
    expect(unauthRes.status).toBe(401);

    const token = await loginReviewer(app);

    const challenge = await db.challenge.create({
      data: {
        name: 'Stats Challenge',
        repo: 'org/stats-repo',
        runnerType: 'node',
        config: {},
      },
    });
    const candidate = await db.candidate.create({ data: { githubUsername: 'stats-cand' } });

    const queuedSub = await db.submission.create({
      data: {
        challengeId: challenge.id,
        candidateId: candidate.id,
        prNumber: 1,
        commitSha: '1'.repeat(40),
        status: 'queued',
      },
    });
    await db.submission.create({
      data: {
        challengeId: challenge.id,
        candidateId: candidate.id,
        prNumber: 2,
        commitSha: '2'.repeat(40),
        status: 'completed',
      },
    });
    await db.submission.create({
      data: {
        challengeId: challenge.id,
        candidateId: candidate.id,
        prNumber: 3,
        commitSha: '3'.repeat(40),
        status: 'completed',
      },
    });
    await db.submission.create({
      data: {
        challengeId: challenge.id,
        candidateId: candidate.id,
        prNumber: 4,
        commitSha: '4'.repeat(40),
        status: 'error',
      },
    });

    await testQueue.enqueue(queuedSub.id);

    const res = await request(app).get('/queue/stats').set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body).toEqual({
      queue: {
        waiting: 1,
        active: 0,
        delayed: 0,
        completed: 0,
        failed: 0,
      },
      submissions: {
        queued: 1,
        running: 0,
        completed: 2,
        failed: 0,
        timed_out: 0,
        error: 1,
      },
    });
    expect(UUID_FINDER.test(JSON.stringify(res.body))).toBe(false);
  });

  it('returns 500 internal_error promptly when Redis is unreachable', async () => {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const address = server.address();
    const closedPort = typeof address === 'object' && address !== null ? address.port : 0;
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve())),
    );

    const unreachableQueue = createSubmissionQueue({
      redisUrl: `redis://127.0.0.1:${closedPort}/15`,
      prefix: `unreachable-${randomUUID()}`,
    });

    const app = createApp({
      auth: {
        db,
        jwtSecret: JWT_SECRET,
        tokenTtlSeconds: 900,
        logger: createSilentLogger(),
      },
      queueStats: unreachableQueue,
    });

    try {
      const token = await loginReviewer(app);
      const startedAt = Date.now();
      const res = await request(app).get('/queue/stats').set('Authorization', `Bearer ${token}`);
      const elapsedMs = Date.now() - startedAt;

      expect(res.status).toBe(500);
      expect(res.body).toEqual({ error: 'internal_error' });
      expect(elapsedMs).toBeLessThan(3000);
    } finally {
      await unreachableQueue.close();
    }
  });
});
