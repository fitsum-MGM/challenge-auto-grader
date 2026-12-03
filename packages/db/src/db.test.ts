import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Prisma, createDbClient, type PrismaClient } from './index.js';
import { assertTestDatabaseUrl } from './test-guard.js';

const ALL_TABLES = [
  'audit_log',
  'submission_statuses',
  'pr_comments',
  'score_adjustments',
  'similarity_flags',
  'results',
  'grading_runs',
  'submissions',
  'candidates',
  'challenges',
  'users',
] as const;

function getPrismaCode(err: unknown): string | undefined {
  if (err instanceof Prisma.PrismaClientKnownRequestError) {
    return err.code;
  }
  return undefined;
}

function getPgCode(err: unknown): string | undefined {
  if (err instanceof Prisma.PrismaClientKnownRequestError) {
    const meta = err.meta as
      { driverAdapterError?: { cause?: { originalCode?: string } } } | undefined;
    return meta?.driverAdapterError?.cause?.originalCode;
  }
  return undefined;
}

function orderedPair(id1: string, id2: string): [string, string] {
  return id1 < id2 ? [id1, id2] : [id2, id1];
}

describe('assertTestDatabaseUrl', () => {
  it('throws for URLs whose database name does not end in _test', () => {
    expect(() => assertTestDatabaseUrl('postgresql://grader:pass@127.0.0.1:5433/grader')).toThrow();
    expect(() =>
      assertTestDatabaseUrl('postgresql://grader:pass@127.0.0.1:5433/postgres'),
    ).toThrow();
    expect(() => assertTestDatabaseUrl('postgresql://grader:pass@127.0.0.1:5433/')).toThrow();
    expect(() => assertTestDatabaseUrl(undefined)).toThrow();
    expect(() => assertTestDatabaseUrl('not-a-url')).toThrow();
  });

  it('passes for URLs whose database name ends in _test', () => {
    const url = 'postgresql://grader:pass@127.0.0.1:5433/grader_test';
    expect(assertTestDatabaseUrl(url)).toBe(url);
    expect(
      assertTestDatabaseUrl('postgresql://grader:pass@127.0.0.1:5433/ci_test?schema=public'),
    ).toBe('postgresql://grader:pass@127.0.0.1:5433/ci_test?schema=public');
  });
});

describe('database schema and constraints', () => {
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

  async function createSubmissionFixtures() {
    const challenge = await db.challenge.create({
      data: {
        name: 'Node CRUD',
        repo: `org/repo-${randomUUID()}`,
        runnerType: 'node-crud',
        config: { weights: { tests: 50 } },
      },
    });
    const candidate = await db.candidate.create({
      data: {
        githubUsername: `user-${randomUUID()}`,
        displayName: 'Test Candidate',
      },
    });
    const submission = await db.submission.create({
      data: {
        challengeId: challenge.id,
        candidateId: candidate.id,
        prNumber: 1,
        commitSha: 'abc1234',
      },
    });
    return { challenge, candidate, submission };
  }

  it('creates all 8 tables after migrating an empty database', async () => {
    const rows = await db.$queryRaw<Array<{ tablename: string }>>`
      SELECT tablename
      FROM pg_tables
      WHERE schemaname = 'public'
    `;
    const names = new Set(rows.map((r) => r.tablename));
    for (const table of ALL_TABLES) {
      expect(names.has(table)).toBe(true);
    }
  });

  describe('submissions', () => {
    it('rejects a duplicate (challenge_id, candidate_id, commit_sha) triple', async () => {
      const { challenge, candidate } = await createSubmissionFixtures();

      await expect(
        db.submission.create({
          data: {
            challengeId: challenge.id,
            candidateId: candidate.id,
            prNumber: 2,
            commitSha: 'abc1234',
          },
        }),
      ).rejects.toSatisfy((err: unknown) => getPrismaCode(err) === 'P2002');
    });

    it('allows the same commit for a different candidate', async () => {
      const { challenge } = await createSubmissionFixtures();
      const otherCandidate = await db.candidate.create({
        data: { githubUsername: `other-${randomUUID()}` },
      });

      const submission = await db.submission.create({
        data: {
          challengeId: challenge.id,
          candidateId: otherCandidate.id,
          prNumber: 2,
          commitSha: 'abc1234',
        },
      });
      expect(submission.commitSha).toBe('abc1234');
    });

    it('allows the same candidate with a different commit', async () => {
      const { challenge, candidate } = await createSubmissionFixtures();

      const submission = await db.submission.create({
        data: {
          challengeId: challenge.id,
          candidateId: candidate.id,
          prNumber: 2,
          commitSha: 'def5678',
        },
      });
      expect(submission.commitSha).toBe('def5678');
    });
  });

  describe('unique columns', () => {
    it('rejects a duplicate candidates.github_username', async () => {
      await db.candidate.create({ data: { githubUsername: 'alice' } });

      await expect(db.candidate.create({ data: { githubUsername: 'alice' } })).rejects.toSatisfy(
        (err: unknown) => getPrismaCode(err) === 'P2002',
      );
    });

    it('rejects a duplicate users.email', async () => {
      await db.user.create({
        data: {
          email: 'reviewer@example.com',
          passwordHash: 'hashed-secret',
          role: 'reviewer',
        },
      });

      await expect(
        db.user.create({
          data: {
            email: 'reviewer@example.com',
            passwordHash: 'other-hash',
            role: 'admin',
          },
        }),
      ).rejects.toSatisfy((err: unknown) => getPrismaCode(err) === 'P2002');
    });

    it('rejects a duplicate challenges.repo', async () => {
      await db.challenge.create({
        data: {
          name: 'Challenge A',
          repo: 'org/challenge-a',
          runnerType: 'node-crud',
          config: {},
        },
      });

      await expect(
        db.challenge.create({
          data: {
            name: 'Challenge B',
            repo: 'org/challenge-a',
            runnerType: 'node-crud',
            config: {},
          },
        }),
      ).rejects.toSatisfy((err: unknown) => getPrismaCode(err) === 'P2002');
    });
  });

  describe('foreign keys', () => {
    it('rejects a submission referencing a nonexistent challenge_id', async () => {
      const candidate = await db.candidate.create({
        data: { githubUsername: `cand-${randomUUID()}` },
      });

      await expect(
        db.submission.create({
          data: {
            challengeId: randomUUID(),
            candidateId: candidate.id,
            prNumber: 1,
            commitSha: 'deadbeef',
          },
        }),
      ).rejects.toSatisfy((err: unknown) => getPrismaCode(err) === 'P2003');
    });

    it('rejects deleting a challenge that has submissions', async () => {
      const { challenge } = await createSubmissionFixtures();

      await expect(db.challenge.delete({ where: { id: challenge.id } })).rejects.toSatisfy(
        (err: unknown) => getPrismaCode(err) === 'P2003',
      );
    });
  });

  describe('results', () => {
    it('accepts a valid result', async () => {
      const { submission } = await createSubmissionFixtures();
      const run = await db.gradingRun.create({
        data: { submissionId: submission.id },
      });

      const valid = await db.result.create({
        data: {
          runId: run.id,
          testsPassed: 8,
          testsTotal: 10,
          quality: { lintErrors: 0 },
          scoreTotal: 85.5,
          scoreBreakdown: { tests: 40 },
        },
      });
      expect(valid.testsPassed).toBe(8);
    });

    it('rejects a second result for the same run', async () => {
      const { submission } = await createSubmissionFixtures();
      const run = await db.gradingRun.create({
        data: { submissionId: submission.id },
      });
      await db.result.create({
        data: {
          runId: run.id,
          testsPassed: 8,
          testsTotal: 10,
          quality: {},
          scoreTotal: 80,
          scoreBreakdown: {},
        },
      });

      await expect(
        db.result.create({
          data: {
            runId: run.id,
            testsPassed: 5,
            testsTotal: 10,
            quality: {},
            scoreTotal: 50,
            scoreBreakdown: {},
          },
        }),
      ).rejects.toSatisfy((err: unknown) => getPrismaCode(err) === 'P2002');
    });

    it('rejects a score_total of 101', async () => {
      const { submission } = await createSubmissionFixtures();
      const run = await db.gradingRun.create({
        data: { submissionId: submission.id },
      });

      await expect(
        db.result.create({
          data: {
            runId: run.id,
            testsPassed: 10,
            testsTotal: 10,
            quality: {},
            scoreTotal: 101,
            scoreBreakdown: {},
          },
        }),
      ).rejects.toSatisfy((err: unknown) => getPgCode(err) === '23514');
    });

    it('rejects a score_total of -1', async () => {
      const { submission } = await createSubmissionFixtures();
      const run = await db.gradingRun.create({
        data: { submissionId: submission.id },
      });

      await expect(
        db.result.create({
          data: {
            runId: run.id,
            testsPassed: 10,
            testsTotal: 10,
            quality: {},
            scoreTotal: -1,
            scoreBreakdown: {},
          },
        }),
      ).rejects.toSatisfy((err: unknown) => getPgCode(err) === '23514');
    });

    it('rejects tests_passed greater than tests_total', async () => {
      const { submission } = await createSubmissionFixtures();
      const run = await db.gradingRun.create({
        data: { submissionId: submission.id },
      });

      await expect(
        db.result.create({
          data: {
            runId: run.id,
            testsPassed: 11,
            testsTotal: 10,
            quality: {},
            scoreTotal: 90,
            scoreBreakdown: {},
          },
        }),
      ).rejects.toSatisfy((err: unknown) => getPgCode(err) === '23514');
    });
  });

  describe('similarity_flags', () => {
    it('rejects a self-flag', async () => {
      const { submission } = await createSubmissionFixtures();

      await expect(
        db.similarityFlag.create({
          data: {
            submissionAId: submission.id,
            submissionBId: submission.id,
            similarity: 0.9,
            details: {},
          },
        }),
      ).rejects.toSatisfy((err: unknown) => getPgCode(err) === '23514');
    });

    it('rejects a pair in the wrong order', async () => {
      const { challenge, candidate, submission: sub1 } = await createSubmissionFixtures();
      const sub2 = await db.submission.create({
        data: {
          challengeId: challenge.id,
          candidateId: candidate.id,
          prNumber: 2,
          commitSha: 'fff9999',
        },
      });
      const [first, second] = orderedPair(sub1.id, sub2.id);

      await expect(
        db.similarityFlag.create({
          data: {
            submissionAId: second,
            submissionBId: first,
            similarity: 0.85,
            details: {},
          },
        }),
      ).rejects.toSatisfy((err: unknown) => getPgCode(err) === '23514');
    });

    it('rejects the reversed copy of an existing flag', async () => {
      const { challenge, candidate, submission: sub1 } = await createSubmissionFixtures();
      const sub2 = await db.submission.create({
        data: {
          challengeId: challenge.id,
          candidateId: candidate.id,
          prNumber: 2,
          commitSha: 'fff9999',
        },
      });
      const [first, second] = orderedPair(sub1.id, sub2.id);

      await db.similarityFlag.create({
        data: {
          submissionAId: first,
          submissionBId: second,
          similarity: 0.85,
          details: {},
        },
      });

      await expect(
        db.similarityFlag.create({
          data: {
            submissionAId: second,
            submissionBId: first,
            similarity: 0.85,
            details: {},
          },
        }),
      ).rejects.toSatisfy((err: unknown) => getPgCode(err) === '23514');
    });

    it('rejects the same pair twice', async () => {
      const { challenge, candidate, submission: sub1 } = await createSubmissionFixtures();
      const sub2 = await db.submission.create({
        data: {
          challengeId: challenge.id,
          candidateId: candidate.id,
          prNumber: 2,
          commitSha: 'fff9999',
        },
      });
      const [first, second] = orderedPair(sub1.id, sub2.id);

      await db.similarityFlag.create({
        data: {
          submissionAId: first,
          submissionBId: second,
          similarity: 0.85,
          details: {},
        },
      });

      await expect(
        db.similarityFlag.create({
          data: {
            submissionAId: first,
            submissionBId: second,
            similarity: 0.5,
            details: {},
          },
        }),
      ).rejects.toSatisfy((err: unknown) => getPrismaCode(err) === 'P2002');
    });

    it('rejects similarity of 1.5', async () => {
      const { challenge, candidate, submission: sub1 } = await createSubmissionFixtures();
      const sub2 = await db.submission.create({
        data: {
          challengeId: challenge.id,
          candidateId: candidate.id,
          prNumber: 2,
          commitSha: 'fff9999',
        },
      });
      const [first, second] = orderedPair(sub1.id, sub2.id);

      await expect(
        db.similarityFlag.create({
          data: {
            submissionAId: first,
            submissionBId: second,
            similarity: 1.5,
            details: {},
          },
        }),
      ).rejects.toSatisfy((err: unknown) => getPgCode(err) === '23514');
    });

    it('accepts a valid flag in canonical order', async () => {
      const { challenge, candidate, submission: sub1 } = await createSubmissionFixtures();
      const sub2 = await db.submission.create({
        data: {
          challengeId: challenge.id,
          candidateId: candidate.id,
          prNumber: 2,
          commitSha: 'fff9999',
        },
      });
      const [first, second] = orderedPair(sub1.id, sub2.id);

      const flag = await db.similarityFlag.create({
        data: {
          submissionAId: first,
          submissionBId: second,
          similarity: 0.875,
          details: { matchedKgrams: 42 },
        },
      });
      expect(flag.submissionAId).toBe(first);
      expect(flag.submissionBId).toBe(second);
    });
  });

  describe('defaults', () => {
    it('sets submission status to queued and populates created_at', async () => {
      const { submission } = await createSubmissionFixtures();
      expect(submission.status).toBe('queued');
      expect(submission.createdAt).toBeInstanceOf(Date);
    });

    it('sets similarity_flags reviewed to false by default', async () => {
      const { challenge, candidate, submission: sub1 } = await createSubmissionFixtures();
      const sub2 = await db.submission.create({
        data: {
          challengeId: challenge.id,
          candidateId: candidate.id,
          prNumber: 2,
          commitSha: 'bbb2222',
        },
      });
      const [first, second] = orderedPair(sub1.id, sub2.id);

      const flag = await db.similarityFlag.create({
        data: {
          submissionAId: first,
          submissionBId: second,
          similarity: 0.5,
          details: {},
        },
      });
      expect(flag.reviewed).toBe(false);
    });
  });

  describe('enums', () => {
    it('rejects an invalid submission status at the database level', async () => {
      const challenge = await db.challenge.create({
        data: {
          name: 'Enum Test',
          repo: `org/enum-${randomUUID()}`,
          runnerType: 'node-crud',
          config: {},
        },
      });
      const candidate = await db.candidate.create({
        data: { githubUsername: `enum-${randomUUID()}` },
      });

      await expect(
        db.$executeRaw`
          INSERT INTO "submissions" ("id", "challenge_id", "candidate_id", "pr_number", "commit_sha", "status")
          VALUES (${randomUUID()}::uuid, ${challenge.id}::uuid, ${candidate.id}::uuid, 1, 'badstatus', 'not_a_status'::"submission_status")
        `,
      ).rejects.toSatisfy((err: unknown) => getPgCode(err) === '22P02');
    });

    it('rejects an invalid user role at the database level', async () => {
      await expect(
        db.$executeRaw`
          INSERT INTO "users" ("id", "email", "password_hash", "role")
          VALUES (${randomUUID()}::uuid, 'badrole@example.com', 'hash', 'superadmin'::"user_role")
        `,
      ).rejects.toSatisfy((err: unknown) => getPgCode(err) === '22P02');
    });
  });

  describe('audit_log nullable user_id and foreign key constraints', () => {
    it('accepts a null user_id in audit_log', async () => {
      const entry = await db.auditLog.create({
        data: {
          userId: null,
          action: 'auth.login.failure',
          target: 'unknown-account',
        },
      });

      expect(entry.userId).toBeNull();
      expect(entry.action).toBe('auth.login.failure');
      expect(entry.target).toBe('unknown-account');
    });

    it('rejects a non-null user_id that does not exist', async () => {
      await expect(
        db.auditLog.create({
          data: {
            userId: randomUUID(),
            action: 'auth.login.failure',
            target: 'nonexistent',
          },
        }),
      ).rejects.toSatisfy((err: unknown) => getPrismaCode(err) === 'P2003');
    });

    it('rejects deleting a user that has audit_log rows', async () => {
      const user = await db.user.create({
        data: {
          email: `audit-user-${randomUUID()}@example.com`,
          passwordHash: '!locked-no-login',
          role: 'reviewer',
        },
      });
      await db.auditLog.create({
        data: {
          userId: user.id,
          action: 'auth.login.success',
          target: user.id,
        },
      });

      await expect(db.user.delete({ where: { id: user.id } })).rejects.toSatisfy(
        (err: unknown) => getPrismaCode(err) === 'P2003',
      );
    });
  });

  describe('feedback tracking tables', () => {
    it('rejects invalid submission_statuses.state', async () => {
      const { submission } = await createSubmissionFixtures();
      await expect(
        db.submissionStatusRecord.create({
          data: { submissionId: submission.id, state: 'failure' },
        }),
      ).rejects.toSatisfy((err: unknown) => getPgCode(err) === '23514');
    });

    it('rejects pr_comments with pr_number 0', async () => {
      const { challenge } = await createSubmissionFixtures();
      await expect(
        db.prComment.create({
          data: { challengeId: challenge.id, prNumber: 0, commentId: 123n },
        }),
      ).rejects.toSatisfy((err: unknown) => getPgCode(err) === '23514');
    });

    it('rejects pr_comments with comment_id 0', async () => {
      const { challenge } = await createSubmissionFixtures();
      await expect(
        db.prComment.create({
          data: { challengeId: challenge.id, prNumber: 1, commentId: 0n },
        }),
      ).rejects.toSatisfy((err: unknown) => getPgCode(err) === '23514');
    });

    it('rejects duplicate (challenge_id, pr_number) in pr_comments', async () => {
      const { challenge } = await createSubmissionFixtures();
      await db.prComment.create({
        data: { challengeId: challenge.id, prNumber: 7, commentId: 1001n },
      });
      await expect(
        db.prComment.create({
          data: { challengeId: challenge.id, prNumber: 7, commentId: 1002n },
        }),
      ).rejects.toSatisfy((err: unknown) => getPrismaCode(err) === 'P2002');
    });

    it('rejects deleting a submission that has submission_statuses rows', async () => {
      const { submission } = await createSubmissionFixtures();
      await db.submissionStatusRecord.create({
        data: { submissionId: submission.id, state: 'pending' },
      });
      await expect(db.submission.delete({ where: { id: submission.id } })).rejects.toSatisfy(
        (err: unknown) => getPrismaCode(err) === 'P2003',
      );
    });

    it('rejects deleting a challenge that has pr_comments rows', async () => {
      const { challenge } = await createSubmissionFixtures();
      await db.prComment.create({
        data: { challengeId: challenge.id, prNumber: 9, commentId: 2001n },
      });
      await expect(db.challenge.delete({ where: { id: challenge.id } })).rejects.toSatisfy(
        (err: unknown) => getPrismaCode(err) === 'P2003',
      );
    });
  });
});
