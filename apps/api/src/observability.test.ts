import type { PrismaClient } from '@grader/db';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { createApp } from './app.js';

describe('GET /health (deep readiness)', () => {
  it('returns 200 ok when DB, Redis, and at least one worker are healthy', async () => {
    const app = createApp({
      health: {
        checkDb: () => Promise.resolve(),
        checkRedis: () => Promise.resolve(),
        getActiveWorkers: () => Promise.resolve(2),
      },
    });

    const res = await request(app).get('/health');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      status: 'ok',
      db: 'ok',
      redis: 'ok',
      activeWorkers: 2,
    });
  });

  it('returns 200 degraded when DB and Redis are healthy but 0 workers are active', async () => {
    const app = createApp({
      health: {
        checkDb: () => Promise.resolve(),
        checkRedis: () => Promise.resolve(),
        getActiveWorkers: () => Promise.resolve(0),
      },
    });

    const res = await request(app).get('/health');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      status: 'degraded',
      db: 'ok',
      redis: 'ok',
      activeWorkers: 0,
    });
  });

  it('returns 503 unhealthy when DB check fails', async () => {
    const app = createApp({
      health: {
        checkDb: () => Promise.reject(new Error('DB connection refused')),
        checkRedis: () => Promise.resolve(),
        getActiveWorkers: () => Promise.resolve(1),
      },
    });

    const res = await request(app).get('/health');
    expect(res.status).toBe(503);
    expect(res.body).toEqual({
      status: 'unhealthy',
      db: 'error',
      redis: 'ok',
      activeWorkers: 1,
    });
  });

  it('returns 503 unhealthy when Redis check fails', async () => {
    const app = createApp({
      health: {
        checkDb: () => Promise.resolve(),
        checkRedis: () => Promise.reject(new Error('Redis unreachable')),
        getActiveWorkers: () => Promise.resolve(0),
      },
    });

    const res = await request(app).get('/health');
    expect(res.status).toBe(503);
    expect(res.body).toEqual({
      status: 'unhealthy',
      db: 'ok',
      redis: 'error',
      activeWorkers: 0,
    });
  });
});

describe('GET /metrics', () => {
  const now = new Date('2026-12-07T12:00:00.000Z');
  const metricsToken = 'metrics-secret-token-123456';

  function makeMockDb(): PrismaClient {
    const t0 = new Date(now.getTime() - 2 * 60 * 60 * 1000);
    const tOld = new Date(now.getTime() - 48 * 60 * 60 * 1000);

    return {
      gradingRun: {
        findMany: vi.fn(() =>
          Promise.resolve([
            {
              status: 'completed',
              failureReason: null,
              startedAt: t0,
              finishedAt: new Date(t0.getTime() + 1000),
            },
            {
              status: 'completed',
              failureReason: null,
              startedAt: t0,
              finishedAt: new Date(t0.getTime() + 5000),
            },
            {
              status: 'timed_out',
              failureReason: 'timed_out',
              startedAt: t0,
              finishedAt: new Date(t0.getTime() + 30000),
            },
            {
              status: 'failed',
              failureReason: 'github_api_error',
              startedAt: tOld,
              finishedAt: new Date(tOld.getTime() + 500),
            },
          ]),
        ),
      },
    } as unknown as PrismaClient;
  }

  const mockQueue = {
    getSubmissionQueueCounts: vi.fn(() =>
      Promise.resolve({
        waiting: 3,
        active: 1,
        delayed: 0,
        completed: 10,
        failed: 2,
      }),
    ),
  };

  it('rejects unauthenticated requests with 401', async () => {
    const app = createApp({
      metrics: {
        db: makeMockDb(),
        queue: mockQueue,
        metricsToken,
        now: () => now,
      },
    });

    const res = await request(app).get('/metrics');
    expect(res.status).toBe(401);
    expect(res.body).toEqual({ error: 'unauthorized' });

    const badRes = await request(app).get('/metrics').set('X-Metrics-Token', 'wrong-token');
    expect(badRes.status).toBe(401);
  });

  it('returns structured JSON metrics when authorized with X-Metrics-Token', async () => {
    const app = createApp({
      metrics: {
        db: makeMockDb(),
        queue: mockQueue,
        metricsToken,
        now: () => now,
      },
    });

    const res = await request(app).get('/metrics').set('X-Metrics-Token', metricsToken);

    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body).toEqual({
      queue: {
        waiting: 3,
        active: 1,
        delayed: 0,
        completed: 10,
        failed: 2,
      },
      runs: {
        allTime: {
          byStatus: { completed: 2, timed_out: 1, failed: 1 },
          byFailureReason: { timed_out: 1, github_api_error: 1 },
        },
        last24h: {
          byStatus: { completed: 2, timed_out: 1 },
          byFailureReason: { timed_out: 1 },
        },
      },
      durationMs: {
        count: 2,
        avg: 3000,
        p50: 1000,
        p95: 5000,
      },
      sandboxTimeouts: 1,
      githubApiErrors: 1,
    });
  });

  it('returns Prometheus text exposition format when Accept: text/plain is requested', async () => {
    const app = createApp({
      metrics: {
        db: makeMockDb(),
        queue: mockQueue,
        metricsToken,
        now: () => now,
      },
    });

    const res = await request(app)
      .get('/metrics')
      .set('Authorization', `Bearer ${metricsToken}`)
      .set('Accept', 'text/plain');

    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('text/plain');
    expect(res.text).toContain('grader_queue_depth{state="waiting"} 3');
    expect(res.text).toContain('grader_job_duration_ms{quantile="0.95"} 5000');
    expect(res.text).toContain('grader_sandbox_timeouts_total 1');
    expect(res.text).toContain('grader_github_api_errors_total 1');
  });
});
