import { randomUUID } from 'node:crypto';
import { hashPassword, signAccessToken } from '@grader/auth';
import {
  assertTestDatabaseUrl,
  createDbClient,
  truncateAllTables,
  type PrismaClient,
  type UserRole,
} from '@grader/db';
import type { ReviewSimilarityFlagResponse, SimilarityFlagListResponse } from '@grader/shared';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp, type AuthLogger } from './app.js';

const JWT_SECRET = 'similarity-routes-test-secret-32-chars';
const TOKEN_TTL_SECONDS = 900;

function makeCapturingLogger(): AuthLogger {
  return {
    info: () => {},
    warn: () => {},
    error: () => {},
  };
}

describe('Similarity flags REST API', () => {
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

  async function seedUserAndToken(role: UserRole = 'reviewer') {
    const passwordHash = await hashPassword('test-password-123');
    const user = await db.user.create({
      data: { email: `${role}-${randomUUID().slice(0, 6)}@example.com`, passwordHash, role },
    });
    const token = await signAccessToken({ userId: user.id, role: user.role }, JWT_SECRET, {
      expiresInSeconds: TOKEN_TTL_SECONDS,
    });
    return { user, token };
  }

  async function seedFlag(opts: {
    challengeId?: string;
    challengeName?: string;
    usernameA: string;
    usernameB: string;
    similarity: number;
    reviewed?: boolean;
  }) {
    const challenge = opts.challengeId
      ? await db.challenge.findUniqueOrThrow({ where: { id: opts.challengeId } })
      : await db.challenge.create({
          data: {
            name: opts.challengeName ?? 'Challenge',
            repo: `org/repo-${randomUUID().slice(0, 6)}`,
            runnerType: 'node-crud',
            config: {},
          },
        });

    const candA = await db.candidate.create({ data: { githubUsername: opts.usernameA } });
    const candB = await db.candidate.create({ data: { githubUsername: opts.usernameB } });

    const subA = await db.submission.create({
      data: {
        challengeId: challenge.id,
        candidateId: candA.id,
        prNumber: 10,
        commitSha: randomUUID().replace(/-/g, '').padEnd(40, 'a').slice(0, 40),
        status: 'completed',
      },
    });
    const subB = await db.submission.create({
      data: {
        challengeId: challenge.id,
        candidateId: candB.id,
        prNumber: 20,
        commitSha: randomUUID().replace(/-/g, '').padEnd(40, 'b').slice(0, 40),
        status: 'completed',
      },
    });

    const [orderedA, orderedB] = [subA.id, subB.id].sort();
    const flag = await db.similarityFlag.create({
      data: {
        submissionAId: orderedA,
        submissionBId: orderedB,
        similarity: opts.similarity,
        reviewed: opts.reviewed ?? false,
        details: {
          k: 5,
          windowSize: 4,
          matchedFingerprints: 18,
          overlappingFilePairs: [
            { fileA: 'src/app.ts', fileB: 'src/index.ts', matchedFingerprints: 18 },
          ],
        },
      },
    });

    return { challenge, flag };
  }

  function buildApp() {
    return createApp({
      auth: {
        db,
        jwtSecret: JWT_SECRET,
        tokenTtlSeconds: TOKEN_TTL_SECONDS,
        logger: makeCapturingLogger(),
      },
    });
  }

  it('requires authentication on GET /similarity/flags and PATCH /similarity/flags/:id/review', async () => {
    const app = buildApp();
    const res1 = await request(app).get('/similarity/flags');
    const res2 = await request(app).patch(`/similarity/flags/${randomUUID()}/review`).send({});

    expect(res1.status).toBe(401);
    expect(res2.status).toBe(401);
  });

  it('lists similarity flags sorted by similarity desc and filters by challengeId and reviewed', async () => {
    const app = buildApp();
    const { token } = await seedUserAndToken('reviewer');

    const { challenge: c1, flag: f1 } = await seedFlag({
      challengeName: 'Challenge One',
      usernameA: 'alice',
      usernameB: 'bob',
      similarity: 0.82,
      reviewed: false,
    });
    const { flag: f2 } = await seedFlag({
      challengeId: c1.id,
      usernameA: 'charlie',
      usernameB: 'dana',
      similarity: 0.94,
      reviewed: true,
    });
    await seedFlag({
      challengeName: 'Challenge Two',
      usernameA: 'eve',
      usernameB: 'frank',
      similarity: 0.89,
      reviewed: false,
    });

    const allC1 = await request(app)
      .get('/similarity/flags')
      .query({ challengeId: c1.id, reviewed: 'all' })
      .set('Authorization', `Bearer ${token}`);

    expect(allC1.status).toBe(200);
    const allBody = allC1.body as SimilarityFlagListResponse;
    expect(allBody.unreviewedCount).toBe(1);
    expect(allBody.items.map((i) => i.id)).toEqual([f2.id, f1.id]);

    const unreviewedC1 = await request(app)
      .get('/similarity/flags')
      .query({ challengeId: c1.id, reviewed: 'false' })
      .set('Authorization', `Bearer ${token}`);

    expect(unreviewedC1.status).toBe(200);
    const unreviewedBody = unreviewedC1.body as SimilarityFlagListResponse;
    expect(unreviewedBody.items.map((i) => i.id)).toEqual([f1.id]);
  });

  it('marks a flag as reviewed, merges reviewNote into details, and writes an audit_log entry', async () => {
    const app = buildApp();
    const { token, user } = await seedUserAndToken('reviewer');
    const { flag } = await seedFlag({
      usernameA: 'alice',
      usernameB: 'bob',
      similarity: 0.91,
      reviewed: false,
    });

    const res = await request(app)
      .patch(`/similarity/flags/${flag.id}/review`)
      .set('Authorization', `Bearer ${token}`)
      .send({ reviewed: true, note: 'Confirmed independent implementation of standard helper' });

    expect(res.status).toBe(200);
    const body = res.body as ReviewSimilarityFlagResponse;
    expect(body.id).toBe(flag.id);
    expect(body.reviewed).toBe(true);
    expect(body.details).toMatchObject({
      matchedFingerprints: 18,
      reviewNote: 'Confirmed independent implementation of standard helper',
      reviewedBy: user.id,
    });

    const audit = await db.auditLog.findFirst({
      where: { userId: user.id, action: 'similarity.flag.review', target: flag.id },
    });
    expect(audit).not.toBeNull();
  });
});
