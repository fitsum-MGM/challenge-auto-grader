import { hashPassword, verifyPassword } from '@grader/auth';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createDbClient, createSubmissionRepository, type PrismaClient } from './index.js';
import { LOCKED_PASSWORD_HASH, runSeed } from './seed.js';
import { assertTestDatabaseUrl } from './test-guard.js';

const ALL_TABLES = [
  'audit_log',
  'score_adjustments',
  'similarity_flags',
  'results',
  'grading_runs',
  'submissions',
  'candidates',
  'challenges',
  'users',
] as const;

describe('runSeed', () => {
  let db: PrismaClient;

  beforeAll(() => {
    const url = assertTestDatabaseUrl(process.env.TEST_DATABASE_URL);
    db = createDbClient(url);
  });

  beforeEach(async () => {
    await db.$executeRawUnsafe(`TRUNCATE TABLE ${ALL_TABLES.join(', ')} CASCADE`);
  });

  afterAll(async () => {
    await db.$disconnect();
  });

  it('creates 3 challenges and 1 reviewer user on an empty database', async () => {
    const summary = await runSeed(db);

    expect(summary).toEqual({ challenges: 3, users: 1 });
    expect(await db.challenge.count()).toBe(3);
    expect(await db.user.count()).toBe(1);
  });

  it('is idempotent when run twice and preserves row ids', async () => {
    const firstSummary = await runSeed(db);
    const firstChallenges = await db.challenge.findMany({ orderBy: { repo: 'asc' } });
    const firstUsers = await db.user.findMany({ orderBy: { email: 'asc' } });

    const secondSummary = await runSeed(db);
    const secondChallenges = await db.challenge.findMany({ orderBy: { repo: 'asc' } });
    const secondUsers = await db.user.findMany({ orderBy: { email: 'asc' } });

    expect(secondSummary).toEqual(firstSummary);
    expect(secondChallenges.map((c) => c.id)).toEqual(firstChallenges.map((c) => c.id));
    expect(secondUsers.map((u) => u.id)).toEqual(firstUsers.map((u) => u.id));
  });

  it('stores the locked placeholder password_hash starting with "!"', async () => {
    await runSeed(db);

    const reviewer = await db.user.findUnique({ where: { email: 'reviewer@example.com' } });
    expect(reviewer).not.toBeNull();
    expect(reviewer?.role).toBe('reviewer');
    expect(reviewer?.passwordHash).toBe(LOCKED_PASSWORD_HASH);
    expect(reviewer?.passwordHash.startsWith('!')).toBe(true);
  });

  it('rejects when NODE_ENV is "production" and writes nothing', async () => {
    const previousNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      await expect(runSeed(db)).rejects.toThrow();
    } finally {
      if (previousNodeEnv === undefined) {
        delete process.env.NODE_ENV;
      } else {
        process.env.NODE_ENV = previousNodeEnv;
      }
    }

    expect(await db.challenge.count()).toBe(0);
    expect(await db.user.count()).toBe(0);
  });

  it('creates a challenge that accepts a submission via submissionRepository.intake', async () => {
    await runSeed(db);

    const challenge = await db.challenge.findFirstOrThrow({ orderBy: { repo: 'asc' } });
    const candidate = await db.candidate.create({
      data: { githubUsername: 'sample-candidate' },
    });
    const repo = createSubmissionRepository(db);

    const result = await repo.intake({
      challengeId: challenge.id,
      candidateId: candidate.id,
      prNumber: 1,
      commitSha: 'seed-test-sha',
    });

    expect(result.created).toBe(true);
    expect(result.submission.challengeId).toBe(challenge.id);
    expect(result.submission.status).toBe('queued');
  });

  it('stores a verifiable password hash when reviewerPasswordHash is provided', async () => {
    const plain = 'reviewer-test-password-123';
    const passwordHash = await hashPassword(plain);

    await runSeed(db, { reviewerPasswordHash: passwordHash });

    const reviewer = await db.user.findUniqueOrThrow({ where: { email: 'reviewer@example.com' } });
    expect(reviewer.passwordHash).toBe(passwordHash);
    await expect(verifyPassword(plain, reviewer.passwordHash)).resolves.toBe(true);
  });

  it('does not overwrite an existing real password hash when re-seeded without a hash', async () => {
    const plain = 'existing-real-password-123';
    const passwordHash = await hashPassword(plain);

    await runSeed(db, { reviewerPasswordHash: passwordHash });
    await runSeed(db);

    const reviewer = await db.user.findUniqueOrThrow({ where: { email: 'reviewer@example.com' } });
    expect(reviewer.passwordHash).toBe(passwordHash);
    await expect(verifyPassword(plain, reviewer.passwordHash)).resolves.toBe(true);
  });
});
