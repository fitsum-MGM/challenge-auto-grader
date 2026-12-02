import { randomUUID } from 'node:crypto';
import { hashPassword, signAccessToken } from '@grader/auth';
import {
  assertTestDatabaseUrl,
  createDbClient,
  truncateAllTables,
  type Prisma,
  type PrismaClient,
  type UserRole,
} from '@grader/db';
import { DEFAULT_SCORING_CONFIG, effectiveScore, scoreRun } from '@grader/scoring';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp, type AuthLogger } from './app.js';

const JWT_SECRET = 'results-integration-test-secret-32-chars';
const TOKEN_TTL_SECONDS = 900;

function makeCapturingLogger(): {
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

describe('Results & score adjustments API', () => {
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

  async function seedUserAndToken(role: UserRole = 'reviewer', email = `${role}@example.com`) {
    const passwordHash = await hashPassword('test-password-123');
    const user = await db.user.create({
      data: { email, passwordHash, role },
    });
    const token = await signAccessToken({ userId: user.id, role: user.role }, JWT_SECRET, {
      expiresInSeconds: TOKEN_TTL_SECONDS,
    });
    return { user, token };
  }

  async function seedResult(automatedScore = 80) {
    const challenge = await db.challenge.create({
      data: {
        name: 'Results Test Challenge',
        repo: `org/repo-${randomUUID().slice(0, 8)}`,
        runnerType: 'node-crud',
        config: {},
      },
    });
    const candidate = await db.candidate.create({
      data: { githubUsername: `cand-${randomUUID().slice(0, 8)}` },
    });
    const submission = await db.submission.create({
      data: {
        challengeId: challenge.id,
        candidateId: candidate.id,
        prNumber: 1,
        commitSha: 'a'.repeat(40),
        status: 'completed',
      },
    });
    const run = await db.gradingRun.create({
      data: {
        submissionId: submission.id,
        status: 'completed',
        startedAt: new Date(),
        finishedAt: new Date(),
        attempt: 1,
      },
    });
    const breakdown = scoreRun(
      {
        report: {
          schemaVersion: 1,
          harness: { id: 'node-crud', version: '1.0.0' },
          port: 3000,
          serverReady: true,
          readyMs: 10,
          tests: [
            {
              id: 't-1',
              requirement: 'REQ-1',
              level: 'required',
              status: 'passed',
              durationMs: 5,
            },
          ],
        },
        findings: [],
      },
      DEFAULT_SCORING_CONFIG,
    );
    const result = await db.result.create({
      data: {
        runId: run.id,
        testsPassed: 1,
        testsTotal: 1,
        quality: { findings: [], server: null, attempts: 1, selectedAttempt: 0 },
        scoreTotal: automatedScore,
        scoreBreakdown: breakdown,
        logReference: null,
      },
    });
    return { challenge, candidate, submission, run, result, breakdown };
  }

  function makeApp(customDb: PrismaClient = db) {
    const { logger, entries } = makeCapturingLogger();
    const app = createApp({
      auth: {
        db: customDb,
        jwtSecret: JWT_SECRET,
        tokenTtlSeconds: TOKEN_TTL_SECONDS,
        logger,
      },
    });
    return { app, entries };
  }

  it('allows a reviewer to add an adjustment, writes one audit row, and returns effectiveScore', async () => {
    const { user, token } = await seedUserAndToken('reviewer');
    const { result } = await seedResult(80);
    const { app } = makeApp();

    const res = await request(app)
      .post(`/results/${result.id}/adjustments`)
      .set('Authorization', `Bearer ${token}`)
      .send({ delta: 5.5, note: 'Good error handling' });

    expect(res.status).toBe(201);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body).toEqual({
      id: expect.any(String) as string,
      resultId: result.id,
      delta: 5.5,
      createdAt: expect.any(String) as string,
      effectiveScore: effectiveScore(80, [5.5]),
    });

    const adjustments = await db.scoreAdjustment.findMany({ where: { resultId: result.id } });
    expect(adjustments).toHaveLength(1);
    expect(adjustments[0].userId).toBe(user.id);

    const audits = await db.auditLog.findMany({ where: { action: 'score.adjustment.create' } });
    expect(audits).toHaveLength(1);
    expect(audits[0].userId).toBe(user.id);
    expect(audits[0].target).toBe(result.id);
  });

  it('allows an admin to add an adjustment with the same guarantees', async () => {
    const { user, token } = await seedUserAndToken('admin');
    const { result } = await seedResult(70);
    const { app } = makeApp();

    const res = await request(app)
      .post(`/results/${result.id}/adjustments`)
      .set('Authorization', `Bearer ${token}`)
      .send({ delta: -10, note: 'Missing edge case' });

    expect(res.status).toBe(201);
    expect((res.body as { effectiveScore: number }).effectiveScore).toBe(60);

    const audits = await db.auditLog.findMany({ where: { action: 'score.adjustment.create' } });
    expect(audits).toHaveLength(1);
    expect(audits[0].userId).toBe(user.id);
    expect(audits[0].target).toBe(result.id);
  });

  it('returns 401 when token is missing or belongs to a deleted user', async () => {
    const { user, token } = await seedUserAndToken('reviewer');
    const { result } = await seedResult(80);
    const { app } = makeApp();

    const noTokenPost = await request(app)
      .post(`/results/${result.id}/adjustments`)
      .send({ delta: 5, note: 'test' });
    expect(noTokenPost.status).toBe(401);

    const noTokenGet = await request(app).get(`/results/${result.id}`);
    expect(noTokenGet.status).toBe(401);

    await db.user.delete({ where: { id: user.id } });

    const deletedUserPost = await request(app)
      .post(`/results/${result.id}/adjustments`)
      .set('Authorization', `Bearer ${token}`)
      .send({ delta: 5, note: 'test' });
    expect(deletedUserPost.status).toBe(401);
  });

  it('returns 400 on invalid resultId without querying score_adjustments', async () => {
    const { token } = await seedUserAndToken('reviewer');
    let queriedAdjustments = false;
    const spyDb: PrismaClient = new Proxy(db, {
      get(target, prop, receiver): unknown {
        if (prop === 'scoreAdjustment') {
          queriedAdjustments = true;
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    const { app } = makeApp(spyDb);

    for (const badId of ['abc', "1' OR '1'='1", 'a'.repeat(100)]) {
      const postRes = await request(app)
        .post(`/results/${encodeURIComponent(badId)}/adjustments`)
        .set('Authorization', `Bearer ${token}`)
        .send({ delta: 5, note: 'valid' });
      expect(postRes.status).toBe(400);
      expect(postRes.body).toEqual({ error: 'invalid_request' });

      const getRes = await request(app)
        .get(`/results/${encodeURIComponent(badId)}`)
        .set('Authorization', `Bearer ${token}`);
      expect(getRes.status).toBe(400);
      expect(getRes.body).toEqual({ error: 'invalid_request' });
    }

    expect(queriedAdjustments).toBe(false);
  });

  it('returns 404 for unknown resultId and stores nothing', async () => {
    const { token } = await seedUserAndToken('reviewer');
    const { app } = makeApp();
    const missingId = randomUUID();

    const postRes = await request(app)
      .post(`/results/${missingId}/adjustments`)
      .set('Authorization', `Bearer ${token}`)
      .send({ delta: 5, note: 'missing result' });
    expect(postRes.status).toBe(404);
    expect(postRes.body).toEqual({ error: 'not_found' });

    const getRes = await request(app)
      .get(`/results/${missingId}`)
      .set('Authorization', `Bearer ${token}`);
    expect(getRes.status).toBe(404);
    expect(getRes.body).toEqual({ error: 'not_found' });

    expect(await db.scoreAdjustment.count()).toBe(0);
  });

  it('rejects all invalid adjustment bodies with 400 and oversized body with 413', async () => {
    const { token } = await seedUserAndToken('reviewer');
    const { result } = await seedResult(80);
    const { app } = makeApp();

    const invalidBodies: unknown[] = [
      { note: 'missing delta' },
      { delta: 5 },
      { delta: 0, note: 'zero delta' },
      { delta: 100.01, note: 'too high' },
      { delta: -100.01, note: 'too low' },
      { delta: '5', note: 'string delta' },
      { delta: 1.234, note: 'three decimals' },
      { delta: 'NaN', note: 'nan string' },
      { delta: 'Infinity', note: 'infinity string' },
      { delta: 5, note: '' },
      { delta: 5, note: '   \t\n  ' },
      { delta: 5, note: 'a'.repeat(1001) },
      { delta: 5, note: 'hello\x00world' },
      { delta: 5, note: 'ok', extra: true },
      ['not', 'an', 'object'],
    ];

    for (const body of invalidBodies) {
      const res = await request(app)
        .post(`/results/${result.id}/adjustments`)
        .set('Authorization', `Bearer ${token}`)
        .send(body as object);
      expect(res.status).toBe(400);
      expect(res.body).toEqual({ error: 'invalid_request' });
    }

    const oversizedRes = await request(app)
      .post(`/results/${result.id}/adjustments`)
      .set('Authorization', `Bearer ${token}`)
      .set('Content-Type', 'application/json')
      .send(JSON.stringify({ delta: 5, note: 'x'.repeat(12_000) }));
    expect(oversizedRes.status).toBe(413);

    expect(await db.scoreAdjustment.count()).toBe(0);
  });

  it('computes effectiveScore with clamping and integer hundredths', async () => {
    const { token } = await seedUserAndToken('reviewer');
    const { app } = makeApp();

    // 80 + 15 + 10 -> 100
    const { result: r1 } = await seedResult(80);
    await request(app)
      .post(`/results/${r1.id}/adjustments`)
      .set('Authorization', `Bearer ${token}`)
      .send({ delta: 15, note: 'a' });
    const r1Second = await request(app)
      .post(`/results/${r1.id}/adjustments`)
      .set('Authorization', `Bearer ${token}`)
      .send({ delta: 10, note: 'b' });
    expect((r1Second.body as { effectiveScore: number }).effectiveScore).toBe(100);

    // 20 - 30 -> 0
    const { result: r2 } = await seedResult(20);
    const r2Res = await request(app)
      .post(`/results/${r2.id}/adjustments`)
      .set('Authorization', `Bearer ${token}`)
      .send({ delta: -30, note: 'c' });
    expect((r2Res.body as { effectiveScore: number }).effectiveScore).toBe(0);

    // 33.33 + 0.01 - 0.02 -> 33.32
    const { result: r3 } = await seedResult(33.33);
    await request(app)
      .post(`/results/${r3.id}/adjustments`)
      .set('Authorization', `Bearer ${token}`)
      .send({ delta: 0.01, note: 'd' });
    const r3Second = await request(app)
      .post(`/results/${r3.id}/adjustments`)
      .set('Authorization', `Bearer ${token}`)
      .send({ delta: -0.02, note: 'e' });
    expect((r3Second.body as { effectiveScore: number }).effectiveScore).toBe(33.32);
  });

  it('GET /results/:resultId returns exact keys, ordered adjustments, advisory true, and no email', async () => {
    const reviewerEmail = 'secret-reviewer-email@example.com';
    const { user, token } = await seedUserAndToken('reviewer', reviewerEmail);
    const { result, run, breakdown } = await seedResult(80);
    const { app } = makeApp();

    await request(app)
      .post(`/results/${result.id}/adjustments`)
      .set('Authorization', `Bearer ${token}`)
      .send({ delta: 5, note: 'first' });
    await request(app)
      .post(`/results/${result.id}/adjustments`)
      .set('Authorization', `Bearer ${token}`)
      .send({ delta: -2.5, note: 'second' });

    const res = await request(app)
      .get(`/results/${result.id}`)
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(Object.keys(res.body as object).sort()).toEqual(
      [
        'adjustments',
        'advisory',
        'automatedScore',
        'breakdown',
        'effectiveScore',
        'id',
        'partial',
        'runId',
        'scoringVersion',
        'testsPassed',
        'testsTotal',
        'unmeasured',
      ].sort(),
    );
    expect(res.body).toEqual({
      id: result.id,
      runId: run.id,
      scoringVersion: breakdown.scoringVersion,
      automatedScore: 80,
      effectiveScore: 82.5,
      partial: breakdown.partial,
      unmeasured: breakdown.unmeasured,
      testsPassed: 1,
      testsTotal: 1,
      breakdown,
      adjustments: [
        {
          id: expect.any(String) as string,
          delta: 5,
          note: 'first',
          reviewerId: user.id,
          createdAt: expect.any(String) as string,
        },
        {
          id: expect.any(String) as string,
          delta: -2.5,
          note: 'second',
          reviewerId: user.id,
          createdAt: expect.any(String) as string,
        },
      ],
      advisory: true,
    });
    expect(JSON.stringify(res.body)).not.toContain(reviewerEmail);
  });

  it('enforces max 50 adjustments sequentially and under concurrent requests', async () => {
    const { token } = await seedUserAndToken('reviewer');
    const { result: seqResult } = await seedResult(50);
    const { app } = makeApp();

    for (let i = 0; i < 60; i += 1) {
      const res = await request(app)
        .post(`/results/${seqResult.id}/adjustments`)
        .set('Authorization', `Bearer ${token}`)
        .send({ delta: 0.1, note: `seq-${i}` });

      if (i < 50) {
        expect(res.status).toBe(201);
      } else {
        expect(res.status).toBe(409);
        expect(res.body).toEqual({ error: 'too_many_adjustments' });
      }
    }
    expect(await db.scoreAdjustment.count({ where: { resultId: seqResult.id } })).toBe(50);

    // Concurrent: 45 existing + 10 parallel -> at most 5 more (total <= 50)
    const { result: concResult } = await seedResult(50);
    for (let i = 0; i < 45; i += 1) {
      const r = await request(app)
        .post(`/results/${concResult.id}/adjustments`)
        .set('Authorization', `Bearer ${token}`)
        .send({ delta: 0.1, note: `pre-${i}` });
      expect(r.status).toBe(201);
    }

    const parallelResponses = await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        request(app)
          .post(`/results/${concResult.id}/adjustments`)
          .set('Authorization', `Bearer ${token}`)
          .send({ delta: 0.1, note: `conc-${i}` }),
      ),
    );
    const createdCount = parallelResponses.filter((r) => r.status === 201).length;
    const conflictCount = parallelResponses.filter((r) => r.status === 409).length;
    expect(createdCount).toBe(5);
    expect(conflictCount).toBe(5);
    expect(await db.scoreAdjustment.count({ where: { resultId: concResult.id } })).toBe(50);
  });

  it('rolls back adjustment and returns 500 when auditLog insert fails', async () => {
    const { token } = await seedUserAndToken('reviewer');
    const { result } = await seedResult(80);

    const failingAuditDb: PrismaClient = new Proxy(db, {
      get(target, prop, receiver): unknown {
        if (prop === '$transaction') {
          return <T>(fn: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> =>
            target.$transaction((tx) => {
              const wrappedTx = new Proxy(tx, {
                get(txTarget, txProp, txReceiver): unknown {
                  if (txProp === 'auditLog') {
                    return {
                      ...txTarget.auditLog,
                      create: () => Promise.reject(new Error('Injected auditLog failure')),
                    };
                  }
                  return Reflect.get(txTarget, txProp, txReceiver);
                },
              });
              return fn(wrappedTx);
            });
        }
        return Reflect.get(target, prop, receiver);
      },
    });

    const { app } = makeApp(failingAuditDb);
    const res = await request(app)
      .post(`/results/${result.id}/adjustments`)
      .set('Authorization', `Bearer ${token}`)
      .send({ delta: 5, note: 'should roll back' });

    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: 'internal_error' });
    expect(await db.scoreAdjustment.count({ where: { resultId: result.id } })).toBe(0);
  });

  it('exposes no PUT, PATCH, or DELETE routes on results or adjustments', async () => {
    const { token } = await seedUserAndToken('admin');
    const { result } = await seedResult(80);
    const { app } = makeApp();

    const paths = [
      `/results/${result.id}`,
      `/results/${result.id}/adjustments`,
      `/results/${result.id}/adjustments/${randomUUID()}`,
    ];

    for (const path of paths) {
      for (const method of ['put', 'patch', 'delete'] as const) {
        const res = await request(app)
          [method](path)
          .set('Authorization', `Bearer ${token}`)
          .send({ delta: 1, note: 'nope' });
        expect([404, 405]).toContain(res.status);
      }
    }
  });

  it('enforces database CHECK constraints and ON DELETE RESTRICT on score_adjustments', async () => {
    const { user } = await seedUserAndToken('reviewer');
    const { result } = await seedResult(80);

    await expect(
      db.$executeRaw`INSERT INTO "score_adjustments" ("id", "result_id", "user_id", "delta", "note") VALUES (${randomUUID()}::uuid, ${result.id}::uuid, ${user.id}::uuid, 0, 'zero')`,
    ).rejects.toThrow();

    await expect(
      db.$executeRaw`INSERT INTO "score_adjustments" ("id", "result_id", "user_id", "delta", "note") VALUES (${randomUUID()}::uuid, ${result.id}::uuid, ${user.id}::uuid, 101, 'too high')`,
    ).rejects.toThrow();

    await expect(
      db.$executeRaw`INSERT INTO "score_adjustments" ("id", "result_id", "user_id", "delta", "note") VALUES (${randomUUID()}::uuid, ${result.id}::uuid, ${user.id}::uuid, -101, 'too low')`,
    ).rejects.toThrow();

    const longNote = 'x'.repeat(1001);
    await expect(
      db.$executeRaw`INSERT INTO "score_adjustments" ("id", "result_id", "user_id", "delta", "note") VALUES (${randomUUID()}::uuid, ${result.id}::uuid, ${user.id}::uuid, 5, ${longNote})`,
    ).rejects.toThrow();

    await db.scoreAdjustment.create({
      data: { resultId: result.id, userId: user.id, delta: 5, note: 'valid' },
    });

    await expect(db.result.delete({ where: { id: result.id } })).rejects.toThrow();
  });

  it('logs only outcome, resultId, and userId — never note text or delta values', async () => {
    const { token } = await seedUserAndToken('reviewer');
    const { result } = await seedResult(80);
    const { app, entries } = makeApp();
    const noteCanary = 'CANARY_NOTE_MUST_NOT_APPEAR_IN_LOGS';
    const deltaCanary = 17.43;

    await request(app)
      .post(`/results/${result.id}/adjustments`)
      .set('Authorization', `Bearer ${token}`)
      .send({ delta: deltaCanary, note: noteCanary });

    await request(app).get(`/results/${result.id}`).set('Authorization', `Bearer ${token}`);

    const serialized = JSON.stringify(entries);
    expect(serialized).not.toContain(noteCanary);
    expect(serialized).not.toContain(String(deltaCanary));
  });

  it('stores and returns hostile note content unchanged as JSON', async () => {
    const { token } = await seedUserAndToken('reviewer');
    const { result } = await seedResult(80);
    const { app } = makeApp();
    const hostileNote = '<script>alert("xss")</script> \'quotes\' 👍 ሰላም';

    const postRes = await request(app)
      .post(`/results/${result.id}/adjustments`)
      .set('Authorization', `Bearer ${token}`)
      .send({ delta: 2, note: hostileNote });
    expect(postRes.status).toBe(201);

    const getRes = await request(app)
      .get(`/results/${result.id}`)
      .set('Authorization', `Bearer ${token}`);
    expect(getRes.status).toBe(200);
    expect(getRes.headers['content-type']).toMatch(/application\/json/);
    const body = getRes.body as { adjustments: Array<{ note: string }> };
    expect(body.adjustments[0].note).toBe(hostileNote);
  });
});
