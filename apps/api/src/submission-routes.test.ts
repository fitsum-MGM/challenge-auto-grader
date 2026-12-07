import { randomUUID } from 'node:crypto';
import { hashPassword, signAccessToken } from '@grader/auth';
import {
  assertTestDatabaseUrl,
  createDbClient,
  truncateAllTables,
  type Prisma,
  type PrismaClient,
  type SubmissionStatus,
  type UserRole,
} from '@grader/db';
import { DEFAULT_SCORING_CONFIG, scoreRun } from '@grader/scoring';
import type {
  CreateSubmissionAdjustmentResponse,
  RegradeSubmissionResponse,
  SubmissionComparisonResponse,
  SubmissionDetailResponse,
  SubmissionListResponse,
} from '@grader/shared';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp, type AuthLogger } from './app.js';
import type { SubmissionRegradeQueue } from './submission-routes.js';

const JWT_SECRET = 'submission-routes-test-secret-32-chars';
const TOKEN_TTL_SECONDS = 900;

function makeCapturingLogger(): AuthLogger {
  return {
    info: () => {},
    warn: () => {},
    error: () => {},
  };
}

function makeBreakdown(passedCount = 1, totalCount = 1) {
  const tests = Array.from({ length: totalCount }, (_, i) => ({
    id: `t-${i + 1}`,
    requirement: `REQ-${i + 1}`,
    level: 'required',
    status: i < passedCount ? 'passed' : 'failed',
    durationMs: 5,
  }));

  return scoreRun(
    {
      report: {
        schemaVersion: 1,
        harness: { id: 'node-crud', version: '1.0.0' },
        port: 3000,
        serverReady: true,
        readyMs: 10,
        tests,
      },
      findings: [],
    },
    DEFAULT_SCORING_CONFIG,
  );
}

describe('Reviewer submissions REST API', () => {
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

  async function seedUserAndToken(
    role: UserRole = 'reviewer',
    email = `${role}-${randomUUID().slice(0, 6)}@example.com`,
  ) {
    const passwordHash = await hashPassword('test-password-123');
    const user = await db.user.create({
      data: { email, passwordHash, role },
    });
    const token = await signAccessToken({ userId: user.id, role: user.role }, JWT_SECRET, {
      expiresInSeconds: TOKEN_TTL_SECONDS,
    });
    return { user, token };
  }

  async function seedSubmissionGraph(opts?: {
    challengeId?: string;
    githubUsername?: string;
    prNumber?: number;
    status?: SubmissionStatus;
    scoreTotal?: number | null;
    attempt?: number;
    logReference?: string | null;
    runnerOutput?: Prisma.InputJsonValue;
    createdAt?: Date;
  }) {
    const challenge = opts?.challengeId
      ? await db.challenge.findUniqueOrThrow({ where: { id: opts.challengeId } })
      : await db.challenge.create({
          data: {
            name: 'Reviewer Test Challenge',
            repo: `org/repo-${randomUUID().slice(0, 8)}`,
            runnerType: 'node-crud',
            config: {},
          },
        });

    const candidate = await db.candidate.create({
      data: {
        githubUsername: opts?.githubUsername ?? `cand-${randomUUID().slice(0, 8)}`,
        displayName: 'Test Candidate',
      },
    });

    const submission = await db.submission.create({
      data: {
        challengeId: challenge.id,
        candidateId: candidate.id,
        prNumber: opts?.prNumber ?? 1,
        commitSha: randomUUID().replace(/-/g, '').padEnd(40, 'a').slice(0, 40),
        status: opts?.status ?? 'completed',
        ...(opts?.createdAt ? { createdAt: opts.createdAt } : {}),
      },
    });

    const run = await db.gradingRun.create({
      data: {
        submissionId: submission.id,
        status: opts?.status ?? 'completed',
        startedAt: new Date(),
        finishedAt: opts?.status === 'queued' || opts?.status === 'running' ? null : new Date(),
        attempt: opts?.attempt ?? 1,
        ...(opts?.runnerOutput !== undefined ? { runnerOutput: opts.runnerOutput } : {}),
      },
    });

    let result = null;
    if (opts?.scoreTotal !== null) {
      const scoreVal = opts?.scoreTotal ?? 80;
      result = await db.result.create({
        data: {
          runId: run.id,
          testsPassed: 1,
          testsTotal: 1,
          quality: { findings: [], server: null },
          scoreTotal: scoreVal,
          scoreBreakdown: makeBreakdown(),
          logReference: opts?.logReference ?? null,
        },
      });
    }

    return { challenge, candidate, submission, run, result };
  }

  function buildApp(submissionQueue?: SubmissionRegradeQueue) {
    return createApp({
      auth: {
        db,
        jwtSecret: JWT_SECRET,
        tokenTtlSeconds: TOKEN_TTL_SECONDS,
        logger: makeCapturingLogger(),
      },
      submissionQueue,
    });
  }

  describe('Authentication enforcement', () => {
    it('returns 401 for unauthenticated requests to all reviewer submission endpoints', async () => {
      const app = buildApp({ enqueue: async () => {} });
      const id = randomUUID();

      const responses = await Promise.all([
        request(app).get('/challenges'),
        request(app).get('/submissions'),
        request(app).get(`/submissions/compare?a=${id}&b=${randomUUID()}`),
        request(app).get(`/submissions/${id}`),
        request(app).post(`/submissions/${id}/regrade`),
        request(app).post(`/submissions/${id}/adjustment`).send({ delta: 5, note: 'good' }),
      ]);

      for (const res of responses) {
        expect(res.status).toBe(401);
        expect(res.headers['www-authenticate']).toBe('Bearer');
        expect(res.headers['cache-control']).toBe('no-store');
      }
    });

    it('allows both reviewer and admin roles', async () => {
      const app = buildApp();
      const reviewer = await seedUserAndToken('reviewer');
      const admin = await seedUserAndToken('admin');

      const res1 = await request(app)
        .get('/submissions')
        .set('Authorization', `Bearer ${reviewer.token}`);
      expect(res1.status).toBe(200);

      const res2 = await request(app)
        .get('/submissions')
        .set('Authorization', `Bearer ${admin.token}`);
      expect(res2.status).toBe(200);
    });
  });

  describe('GET /challenges', () => {
    it('returns challenges ordered newest first for authenticated reviewers', async () => {
      const app = buildApp();
      const { token } = await seedUserAndToken('reviewer');

      const c1 = await db.challenge.create({
        data: {
          name: 'Alpha Challenge',
          repo: `org/alpha-${randomUUID().slice(0, 6)}`,
          runnerType: 'node-crud',
          config: {},
          createdAt: new Date('2026-01-01T00:00:00Z'),
        },
      });
      const c2 = await db.challenge.create({
        data: {
          name: 'Beta Challenge',
          repo: `org/beta-${randomUUID().slice(0, 6)}`,
          runnerType: 'node-crud',
          config: {},
          createdAt: new Date('2026-01-02T00:00:00Z'),
        },
      });

      const res = await request(app).get('/challenges').set('Authorization', `Bearer ${token}`);

      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        items: [
          { id: c2.id, name: 'Beta Challenge', repo: c2.repo, runnerType: 'node-crud' },
          { id: c1.id, name: 'Alpha Challenge', repo: c1.repo, runnerType: 'node-crud' },
        ],
      });
    });
  });

  describe('GET /submissions', () => {
    it('filters by challengeId, status, score range, and candidate username search', async () => {
      const app = buildApp();
      const { token } = await seedUserAndToken('reviewer');

      const challenge1 = await db.challenge.create({
        data: {
          name: 'Challenge One',
          repo: `org/c1-${randomUUID().slice(0, 6)}`,
          runnerType: 'node-crud',
          config: {},
        },
      });
      const challenge2 = await db.challenge.create({
        data: {
          name: 'Challenge Two',
          repo: `org/c2-${randomUUID().slice(0, 6)}`,
          runnerType: 'node-crud',
          config: {},
        },
      });

      const match = await seedSubmissionGraph({
        challengeId: challenge1.id,
        githubUsername: 'alice-dev',
        status: 'completed',
        scoreTotal: 85,
      });
      await seedSubmissionGraph({
        challengeId: challenge1.id,
        githubUsername: 'bob-dev',
        status: 'failed',
        scoreTotal: 40,
      });
      await seedSubmissionGraph({
        challengeId: challenge2.id,
        githubUsername: 'alice-other',
        status: 'completed',
        scoreTotal: 90,
      });

      const peerForSimilarity = await seedSubmissionGraph({
        challengeId: challenge1.id,
        githubUsername: 'charlie-dev',
        status: 'completed',
        scoreTotal: 60,
      });
      const [simA, simB] = [match.submission.id, peerForSimilarity.submission.id].sort();
      await db.similarityFlag.create({
        data: {
          submissionAId: simA,
          submissionBId: simB,
          similarity: 0.9123,
          details: { overlap: 0.91 },
        },
      });

      const res = await request(app)
        .get('/submissions')
        .query({
          challengeId: challenge1.id,
          status: 'completed',
          minScore: 70,
          maxScore: 95,
          search: 'ALICE',
        })
        .set('Authorization', `Bearer ${token}`);

      expect(res.status).toBe(200);
      const body = res.body as SubmissionListResponse;
      expect(body.total).toBe(1);
      expect(body.items).toHaveLength(1);
      expect(body.items[0].id).toBe(match.submission.id);
      expect(body.items[0].scoreTotal).toBe(85);
      expect(body.items[0].similarityFlagCount).toBe(1);
      expect(body.items[0].latestRun?.status).toBe('completed');
    });

    it('supports sorting by score_total and created_at with pagination', async () => {
      const app = buildApp();
      const { token } = await seedUserAndToken('reviewer');

      const s1 = await seedSubmissionGraph({
        scoreTotal: 50,
        createdAt: new Date('2026-01-01T00:00:00Z'),
      });
      const s2 = await seedSubmissionGraph({
        scoreTotal: 95,
        createdAt: new Date('2026-01-02T00:00:00Z'),
      });
      const s3 = await seedSubmissionGraph({
        scoreTotal: 75,
        createdAt: new Date('2026-01-03T00:00:00Z'),
      });

      const page1 = await request(app)
        .get('/submissions')
        .query({ sortBy: 'score_total', sortOrder: 'desc', page: 1, limit: 2 })
        .set('Authorization', `Bearer ${token}`);

      expect(page1.status).toBe(200);
      const page1Body = page1.body as SubmissionListResponse;
      expect(page1Body.total).toBe(3);
      expect(page1Body.totalPages).toBe(2);
      expect(page1Body.items.map((i) => i.id)).toEqual([s2.submission.id, s3.submission.id]);

      const page2 = await request(app)
        .get('/submissions')
        .query({ sortBy: 'score_total', sortOrder: 'desc', page: 2, limit: 2 })
        .set('Authorization', `Bearer ${token}`);

      expect(page2.status).toBe(200);
      const page2Body = page2.body as SubmissionListResponse;
      expect(page2Body.items.map((i) => i.id)).toEqual([s1.submission.id]);

      const byCreatedAsc = await request(app)
        .get('/submissions')
        .query({ sortBy: 'created_at', sortOrder: 'asc' })
        .set('Authorization', `Bearer ${token}`);

      expect(byCreatedAsc.status).toBe(200);
      const ascBody = byCreatedAsc.body as SubmissionListResponse;
      expect(ascBody.items.map((i) => i.id)).toEqual([
        s1.submission.id,
        s2.submission.id,
        s3.submission.id,
      ]);
    });

    it('rejects invalid query parameters with 400', async () => {
      const app = buildApp();
      const { token } = await seedUserAndToken('reviewer');

      const badQueries = [
        { minScore: 80, maxScore: 50 },
        { sortBy: 'sql_injection' },
        { challengeId: 'not-a-uuid' },
        { limit: 500 },
        { unknownParam: '1' },
      ];

      for (const query of badQueries) {
        const res = await request(app)
          .get('/submissions')
          .query(query)
          .set('Authorization', `Bearer ${token}`);
        expect(res.status).toBe(400);
        expect(res.body).toEqual({ error: 'invalid_request' });
      }
    });
  });

  describe('GET /submissions/:id', () => {
    it('returns full submission detail, runs newest first, sanitized/truncated raw log, and similarity flags', async () => {
      const app = buildApp();
      const { token, user } = await seedUserAndToken('reviewer');

      const longLog = `start\x07\x0B\x1B\n${'x'.repeat(20_000)}`;
      const {
        submission,
        run: run1,
        result: res1,
        challenge,
      } = await seedSubmissionGraph({
        scoreTotal: 78,
        attempt: 1,
        logReference: longLog,
      });

      const run2 = await db.gradingRun.create({
        data: {
          submissionId: submission.id,
          status: 'failed',
          attempt: 2,
          failureReason: 'harness_timeout',
          startedAt: new Date(),
          finishedAt: new Date(),
        },
      });

      await db.scoreAdjustment.create({
        data: {
          resultId: res1!.id,
          userId: user.id,
          delta: 5,
          note: 'Good edge case handling',
        },
      });

      const peer = await seedSubmissionGraph({
        challengeId: challenge.id,
        githubUsername: 'peer-user',
        prNumber: 42,
      });

      const [simA, simB] = [peer.submission.id, submission.id].sort();
      await db.similarityFlag.create({
        data: {
          submissionAId: simA,
          submissionBId: simB,
          similarity: 0.875,
          details: { matchedFiles: ['index.js'] },
          reviewed: false,
        },
      });

      const res = await request(app)
        .get(`/submissions/${submission.id}`)
        .set('Authorization', `Bearer ${token}`);

      expect(res.status).toBe(200);
      const body = res.body as SubmissionDetailResponse;
      expect(body.id).toBe(submission.id);
      expect(body.gradingRuns.map((r) => r.id)).toEqual([run2.id, run1.id]);
      expect(body.latestResult?.id).toBe(res1!.id);
      expect(body.latestResult?.scoreTotal).toBe(78);
      expect(body.latestResult?.effectiveScore).toBe(83);
      expect(body.latestResult?.rawLog.truncated).toBe(true);
      expect(body.latestResult?.rawLog.content?.length).toBe(16_384);
      expect(body.latestResult?.rawLog.content).not.toContain('\x07');
      expect(body.latestResult?.rawLog.content).not.toContain('\x1B');
      expect(body.similarityFlags).toHaveLength(1);
      expect(body.similarityFlags[0].otherCandidateUsername).toBe('peer-user');
      expect(body.similarityFlags[0].otherPrNumber).toBe(42);
    });

    it('returns 400 for invalid UUID and 404 for unknown submission', async () => {
      const app = buildApp();
      const { token } = await seedUserAndToken('reviewer');

      const badRes = await request(app)
        .get('/submissions/not-a-uuid')
        .set('Authorization', `Bearer ${token}`);
      expect(badRes.status).toBe(400);

      const missingRes = await request(app)
        .get(`/submissions/${randomUUID()}`)
        .set('Authorization', `Bearer ${token}`);
      expect(missingRes.status).toBe(404);
    });
  });

  describe('GET /submissions/compare', () => {
    it('compares two submissions in the same challenge and includes category sub-scores and similarity flag', async () => {
      const app = buildApp();
      const { token } = await seedUserAndToken('reviewer');

      const subA = await seedSubmissionGraph({ githubUsername: 'cand-a', scoreTotal: 88 });
      const subB = await seedSubmissionGraph({
        challengeId: subA.challenge.id,
        githubUsername: 'cand-b',
        scoreTotal: 72,
      });

      const [simA, simB] = [subA.submission.id, subB.submission.id].sort();
      await db.similarityFlag.create({
        data: {
          submissionAId: simA,
          submissionBId: simB,
          similarity: 0.94,
          details: { tokens: 120 },
        },
      });

      const res = await request(app)
        .get('/submissions/compare')
        .query({ a: subB.submission.id, b: subA.submission.id })
        .set('Authorization', `Bearer ${token}`);

      expect(res.status).toBe(200);
      const body = res.body as SubmissionComparisonResponse;
      expect(body.challenge.id).toBe(subA.challenge.id);
      expect(body.a.submissionId).toBe(subB.submission.id);
      expect(body.a.latestResult?.automatedScore).toBe(72);
      expect(body.a.latestResult?.categories).toHaveProperty('functional');
      expect(body.b.submissionId).toBe(subA.submission.id);
      expect(body.b.latestResult?.automatedScore).toBe(88);
      expect(body.similarityFlag).not.toBeNull();
      expect(body.similarityFlag?.similarity).toBe(0.94);
    });

    it('rejects submissions belonging to different challenges with 400 challenge_mismatch', async () => {
      const app = buildApp();
      const { token } = await seedUserAndToken('reviewer');

      const subA = await seedSubmissionGraph();
      const subB = await seedSubmissionGraph();

      const res = await request(app)
        .get('/submissions/compare')
        .query({ a: subA.submission.id, b: subB.submission.id })
        .set('Authorization', `Bearer ${token}`);

      expect(res.status).toBe(400);
      expect(res.body).toEqual({ error: 'challenge_mismatch' });
    });

    it('rejects identical IDs or missing submissions', async () => {
      const app = buildApp();
      const { token } = await seedUserAndToken('reviewer');
      const subA = await seedSubmissionGraph();

      const sameRes = await request(app)
        .get('/submissions/compare')
        .query({ a: subA.submission.id, b: subA.submission.id })
        .set('Authorization', `Bearer ${token}`);
      expect(sameRes.status).toBe(400);

      const missingRes = await request(app)
        .get('/submissions/compare')
        .query({ a: subA.submission.id, b: randomUUID() })
        .set('Authorization', `Bearer ${token}`);
      expect(missingRes.status).toBe(404);
    });
  });

  describe('POST /submissions/:id/regrade', () => {
    it('creates a new grading run with attempt + 1, enqueues job, writes audit_log, and returns 202', async () => {
      const enqueue = vi.fn(async () => {});
      const removeSubmissionJob = vi.fn(async () => {});
      const app = buildApp({ enqueue, removeSubmissionJob });
      const { token, user } = await seedUserAndToken('reviewer');

      const { submission } = await seedSubmissionGraph({ status: 'completed', attempt: 2 });

      const res = await request(app)
        .post(`/submissions/${submission.id}/regrade`)
        .set('Authorization', `Bearer ${token}`);

      expect(res.status).toBe(202);
      const body = res.body as RegradeSubmissionResponse;
      expect(body.submissionId).toBe(submission.id);
      expect(body.attempt).toBe(3);
      expect(body.status).toBe('queued');

      expect(removeSubmissionJob).toHaveBeenCalledWith(submission.id);
      expect(enqueue).toHaveBeenCalledWith(submission.id);

      const updatedSub = await db.submission.findUniqueOrThrow({ where: { id: submission.id } });
      expect(updatedSub.status).toBe('queued');

      const audit = await db.auditLog.findFirst({
        where: { userId: user.id, action: 'submission.regrade', target: submission.id },
      });
      expect(audit).not.toBeNull();
    });

    it('returns 409 when submission is already queued or running', async () => {
      const enqueue = vi.fn(async () => {});
      const app = buildApp({ enqueue });
      const { token } = await seedUserAndToken('reviewer');

      const { submission } = await seedSubmissionGraph({ status: 'running' });

      const res = await request(app)
        .post(`/submissions/${submission.id}/regrade`)
        .set('Authorization', `Bearer ${token}`);

      expect(res.status).toBe(409);
      expect(res.body).toEqual({ error: 'already_in_progress' });
      expect(enqueue).not.toHaveBeenCalled();
    });

    it('returns 409 when an active queued or running grading_runs record exists', async () => {
      const enqueue = vi.fn(async () => {});
      const app = buildApp({ enqueue });
      const { token } = await seedUserAndToken('reviewer');

      const { submission } = await seedSubmissionGraph({ status: 'completed', attempt: 1 });
      await db.gradingRun.create({
        data: {
          submissionId: submission.id,
          status: 'running',
          attempt: 2,
          startedAt: new Date(),
        },
      });

      const res = await request(app)
        .post(`/submissions/${submission.id}/regrade`)
        .set('Authorization', `Bearer ${token}`);

      expect(res.status).toBe(409);
      expect(res.body).toEqual({ error: 'already_in_progress' });
      expect(enqueue).not.toHaveBeenCalled();
    });

    it('rolls back DB changes and returns 500 if enqueueing fails', async () => {
      const enqueue = vi.fn(() => Promise.reject(new Error('Redis down')));
      const app = buildApp({ enqueue });
      const { token } = await seedUserAndToken('reviewer');

      const { submission } = await seedSubmissionGraph({ status: 'completed', attempt: 1 });

      const res = await request(app)
        .post(`/submissions/${submission.id}/regrade`)
        .set('Authorization', `Bearer ${token}`);

      expect(res.status).toBe(500);
      const subAfter = await db.submission.findUniqueOrThrow({ where: { id: submission.id } });
      expect(subAfter.status).toBe('completed');
      const runs = await db.gradingRun.findMany({ where: { submissionId: submission.id } });
      expect(runs).toHaveLength(1);
    });
  });

  describe('POST /submissions/:id/adjustment', () => {
    it('records manual score adjustment without overwriting automated score and writes audit_log', async () => {
      const app = buildApp();
      const { token, user } = await seedUserAndToken('reviewer');

      const { submission, result } = await seedSubmissionGraph({ scoreTotal: 80 });

      const res = await request(app)
        .post(`/submissions/${submission.id}/adjustment`)
        .set('Authorization', `Bearer ${token}`)
        .send({ delta: -10, note: 'Missing error handling on edge case' });

      expect(res.status).toBe(201);
      const body = res.body as CreateSubmissionAdjustmentResponse;
      expect(body.submissionId).toBe(submission.id);
      expect(body.resultId).toBe(result!.id);
      expect(body.delta).toBe(-10);
      expect(body.automatedScore).toBe(80);
      expect(body.effectiveScore).toBe(70);

      const dbResult = await db.result.findUniqueOrThrow({ where: { id: result!.id } });
      expect(Number(dbResult.scoreTotal)).toBe(80);

      const audit = await db.auditLog.findFirst({
        where: { userId: user.id, action: 'submission.adjustment.create', target: submission.id },
      });
      expect(audit).not.toBeNull();
    });

    it('rejects zero and out-of-bounds deltas with 400', async () => {
      const app = buildApp();
      const { token } = await seedUserAndToken('reviewer');

      const { submission } = await seedSubmissionGraph({ scoreTotal: 80 });

      const zeroDeltaRes = await request(app)
        .post(`/submissions/${submission.id}/adjustment`)
        .set('Authorization', `Bearer ${token}`)
        .send({ delta: 0, note: 'Zero delta' });
      expect(zeroDeltaRes.status).toBe(400);

      const tooHighRes = await request(app)
        .post(`/submissions/${submission.id}/adjustment`)
        .set('Authorization', `Bearer ${token}`)
        .send({ delta: 25, note: 'Too high' });
      expect(tooHighRes.status).toBe(400);

      const tooLowRes = await request(app)
        .post(`/submissions/${submission.id}/adjustment`)
        .set('Authorization', `Bearer ${token}`)
        .send({ delta: -21, note: 'Too low' });
      expect(tooLowRes.status).toBe(400);
    });

    it('returns 409 no_result when submission has no grading result yet', async () => {
      const app = buildApp();
      const { token } = await seedUserAndToken('reviewer');

      const { submission } = await seedSubmissionGraph({ status: 'queued', scoreTotal: null });

      const res = await request(app)
        .post(`/submissions/${submission.id}/adjustment`)
        .set('Authorization', `Bearer ${token}`)
        .send({ delta: 5, note: 'Not graded yet' });

      expect(res.status).toBe(409);
      expect(res.body).toEqual({ error: 'no_result' });
    });
  });
});
