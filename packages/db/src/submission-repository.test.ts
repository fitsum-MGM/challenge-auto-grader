import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  InvalidStatusTransitionError,
  Prisma,
  SubmissionNotFoundError,
  SubmissionStatus,
  createDbClient,
  createSubmissionRepository,
  type PrismaClient,
  type SubmissionRepository,
} from './index.js';
import { assertTestDatabaseUrl } from './test-guard.js';

const ALL_TABLES = [
  'audit_log',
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

describe('submissionRepository', () => {
  let db: PrismaClient;
  let repo: SubmissionRepository;

  beforeAll(() => {
    const url = assertTestDatabaseUrl(process.env.TEST_DATABASE_URL);
    db = createDbClient(url);
    repo = createSubmissionRepository(db);
  });

  beforeEach(async () => {
    await db.$executeRawUnsafe(`TRUNCATE TABLE ${ALL_TABLES.join(', ')} CASCADE`);
  });

  afterAll(async () => {
    await db.$disconnect();
  });

  async function createFixtures() {
    const challenge = await db.challenge.create({
      data: {
        name: 'Node CRUD',
        repo: `org/repo-${randomUUID()}`,
        runnerType: 'node-crud',
        config: {},
      },
    });
    const candidate = await db.candidate.create({
      data: {
        githubUsername: `cand-${randomUUID()}`,
      },
    });
    return { challenge, candidate };
  }

  it('creates a new submission with status queued and created = true', async () => {
    const { challenge, candidate } = await createFixtures();

    const result = await repo.intake({
      challengeId: challenge.id,
      candidateId: candidate.id,
      prNumber: 42,
      commitSha: 'sha-111',
    });

    expect(result.created).toBe(true);
    expect(result.submission.status).toBe(SubmissionStatus.queued);
    expect(result.submission.challengeId).toBe(challenge.id);
    expect(result.submission.candidateId).toBe(candidate.id);
  });

  it('returns the existing submission with created = false on duplicate intake', async () => {
    const { challenge, candidate } = await createFixtures();
    const input = {
      challengeId: challenge.id,
      candidateId: candidate.id,
      prNumber: 42,
      commitSha: 'sha-dup',
    };

    const first = await repo.intake(input);
    const second = await repo.intake(input);

    expect(first.created).toBe(true);
    expect(second.created).toBe(false);
    expect(second.submission.id).toBe(first.submission.id);
    expect(await db.submission.count()).toBe(1);
  });

  it('creates separate rows for a different candidate or a different commit', async () => {
    const { challenge, candidate } = await createFixtures();
    const otherCandidate = await db.candidate.create({
      data: { githubUsername: `other-${randomUUID()}` },
    });

    const first = await repo.intake({
      challengeId: challenge.id,
      candidateId: candidate.id,
      prNumber: 1,
      commitSha: 'shared-sha',
    });
    const diffCandidate = await repo.intake({
      challengeId: challenge.id,
      candidateId: otherCandidate.id,
      prNumber: 2,
      commitSha: 'shared-sha',
    });
    const diffCommit = await repo.intake({
      challengeId: challenge.id,
      candidateId: candidate.id,
      prNumber: 3,
      commitSha: 'other-sha',
    });

    expect(diffCandidate.created).toBe(true);
    expect(diffCandidate.submission.id).not.toBe(first.submission.id);
    expect(diffCommit.created).toBe(true);
    expect(diffCommit.submission.id).not.toBe(first.submission.id);
    expect(await db.submission.count()).toBe(3);
  });

  it('handles 20 concurrent identical intake calls idempotently', async () => {
    const { challenge, candidate } = await createFixtures();
    const input = {
      challengeId: challenge.id,
      candidateId: candidate.id,
      prNumber: 7,
      commitSha: 'concurrent-sha',
    };

    const results = await Promise.all(Array.from({ length: 20 }, () => repo.intake(input)));

    const createdResults = results.filter((r) => r.created);
    const ids = new Set(results.map((r) => r.submission.id));

    expect(createdResults).toHaveLength(1);
    expect(ids.size).toBe(1);
    expect(await db.submission.count()).toBe(1);
  });

  it('propagates P2003 when intake references a nonexistent challengeId', async () => {
    const { candidate } = await createFixtures();

    await expect(
      repo.intake({
        challengeId: randomUUID(),
        candidateId: candidate.id,
        prNumber: 1,
        commitSha: 'missing-challenge',
      }),
    ).rejects.toSatisfy((err: unknown) => getPrismaCode(err) === 'P2003');
  });

  it('getById returns the submission when present and null when unknown', async () => {
    const { challenge, candidate } = await createFixtures();
    const { submission } = await repo.intake({
      challengeId: challenge.id,
      candidateId: candidate.id,
      prNumber: 10,
      commitSha: 'lookup-sha',
    });

    const found = await repo.getById(submission.id);
    const missing = await repo.getById(randomUUID());

    expect(found?.id).toBe(submission.id);
    expect(missing).toBeNull();
  });

  it('transitions queued -> running and persists the change', async () => {
    const { challenge, candidate } = await createFixtures();
    const { submission } = await repo.intake({
      challengeId: challenge.id,
      candidateId: candidate.id,
      prNumber: 11,
      commitSha: 'transition-sha',
    });

    const updated = await repo.transitionStatus(submission.id, SubmissionStatus.running);
    const fetched = await repo.getById(submission.id);

    expect(updated.status).toBe(SubmissionStatus.running);
    expect(fetched?.status).toBe(SubmissionStatus.running);
  });

  it.each([
    {
      initial: SubmissionStatus.queued,
      target: SubmissionStatus.completed,
    },
    {
      initial: SubmissionStatus.completed,
      target: SubmissionStatus.queued,
    },
    {
      initial: SubmissionStatus.completed,
      target: SubmissionStatus.running,
    },
    {
      initial: SubmissionStatus.failed,
      target: SubmissionStatus.error,
    },
  ])(
    'rejects invalid transition $initial -> $target with InvalidStatusTransitionError and leaves status unchanged',
    async ({ initial, target }) => {
      const { challenge, candidate } = await createFixtures();
      const { submission } = await repo.intake({
        challengeId: challenge.id,
        candidateId: candidate.id,
        prNumber: 12,
        commitSha: `invalid-${initial}-${target}`,
      });

      if (initial !== SubmissionStatus.queued) {
        await repo.transitionStatus(submission.id, SubmissionStatus.running);
        if (initial !== SubmissionStatus.running) {
          await repo.transitionStatus(submission.id, initial);
        }
      }

      let caught: unknown;
      try {
        await repo.transitionStatus(submission.id, target);
      } catch (err: unknown) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(InvalidStatusTransitionError);
      const transitionErr = caught as InvalidStatusTransitionError;
      expect(transitionErr.id).toBe(submission.id);
      expect(transitionErr.from).toBe(initial);
      expect(transitionErr.to).toBe(target);

      const persisted = await repo.getById(submission.id);
      expect(persisted?.status).toBe(initial);
    },
  );

  it('rejects transitionStatus on an unknown id with SubmissionNotFoundError', async () => {
    const unknownId = randomUUID();

    let caught: unknown;
    try {
      await repo.transitionStatus(unknownId, SubmissionStatus.running);
    } catch (err: unknown) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(SubmissionNotFoundError);
    expect((caught as SubmissionNotFoundError).id).toBe(unknownId);
  });

  it('allows only one of two concurrent queued -> running transitions to succeed', async () => {
    const { challenge, candidate } = await createFixtures();
    const { submission } = await repo.intake({
      challengeId: challenge.id,
      candidateId: candidate.id,
      prNumber: 13,
      commitSha: 'concurrent-transition',
    });

    const settled = await Promise.allSettled([
      repo.transitionStatus(submission.id, SubmissionStatus.running),
      repo.transitionStatus(submission.id, SubmissionStatus.running),
    ]);

    const fulfilled = settled.filter((r) => r.status === 'fulfilled');
    const rejected = settled.filter((r) => r.status === 'rejected');

    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0].reason).toBeInstanceOf(InvalidStatusTransitionError);

    const persisted = await repo.getById(submission.id);
    expect(persisted?.status).toBe(SubmissionStatus.running);
  });

  it('intakeWithLimit returns created true, existing with created false, and { limited: true } without inserting', async () => {
    const { challenge, candidate } = await createFixtures();

    const first = await repo.intakeWithLimit({
      challengeId: challenge.id,
      candidateId: candidate.id,
      prNumber: 20,
      commitSha: 'limit-sha-1',
      maxSubmissions: 1,
      windowSeconds: 3600,
    });
    expect('limited' in first).toBe(false);
    if ('limited' in first) throw new Error('unexpected');
    expect(first.created).toBe(true);

    const duplicate = await repo.intakeWithLimit({
      challengeId: challenge.id,
      candidateId: candidate.id,
      prNumber: 20,
      commitSha: 'limit-sha-1',
      maxSubmissions: 1,
      windowSeconds: 3600,
    });
    expect('limited' in duplicate).toBe(false);
    if ('limited' in duplicate) throw new Error('unexpected');
    expect(duplicate.created).toBe(false);
    expect(duplicate.submission.id).toBe(first.submission.id);

    const blocked = await repo.intakeWithLimit({
      challengeId: challenge.id,
      candidateId: candidate.id,
      prNumber: 21,
      commitSha: 'limit-sha-2',
      maxSubmissions: 1,
      windowSeconds: 3600,
    });
    expect(blocked).toEqual({ limited: true });

    const all = await db.submission.findMany({ where: { candidateId: candidate.id } });
    expect(all).toHaveLength(1);
  });
});
