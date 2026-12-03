import { randomUUID } from 'node:crypto';
import {
  assertTestDatabaseUrl,
  createDbClient,
  truncateAllTables,
  type PrismaClient,
} from '@grader/db';
import { COMMENT_MARKER, STATUS_CONTEXT } from '@grader/feedback';
import {
  GithubApiError,
  type CreateCommitStatusInput,
  type CreateIssueCommentInput,
  type IssueCommentResult,
  type UpdateIssueCommentInput,
} from '@grader/github';
import type { ScoreResult } from '@grader/scoring';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  syncFeedback,
  type GithubFeedbackClient,
  type SyncFeedbackLogger,
} from './feedback-sync.js';

function makeValidScore(total = 87.5): ScoreResult {
  return {
    scoringVersion: 1,
    total,
    partial: true,
    unmeasured: ['quality', 'documentation'],
    notes: [],
    tests: { passed: 2, total: 3 },
    categories: {
      functional: {
        status: 'measured',
        weight: 50,
        effectiveWeight: 66.67,
        score: 75,
        contribution: 50,
        notes: [],
        details: {
          earnedPoints: 4,
          possiblePoints: 6,
          tests: [
            { id: 'req-health', level: 'required', status: 'passed', points: 2, earned: 2 },
            { id: 'req-create', level: 'required', status: 'passed', points: 2, earned: 2 },
            { id: 'req-delete', level: 'required', status: 'failed', points: 2, earned: 0 },
          ],
        },
      },
      checklist: {
        status: 'measured',
        weight: 15,
        effectiveWeight: 20,
        score: 100,
        contribution: 20,
        notes: [],
        details: { satisfied: ['R1'], unsatisfied: [] },
      },
      hygiene: {
        status: 'measured',
        weight: 10,
        effectiveWeight: 13.33,
        score: 100,
        contribution: 13.33,
        notes: [],
        details: { penaltiesApplied: [] },
      },
      quality: {
        status: 'not_measured',
        weight: 20,
        effectiveWeight: 0,
        score: null,
        contribution: 0,
        notes: ['not_measured_yet'],
        details: {},
      },
      documentation: {
        status: 'not_measured',
        weight: 5,
        effectiveWeight: 0,
        score: null,
        contribution: 0,
        notes: ['not_measured_yet'],
        details: {},
      },
    },
  };
}

function createFakeGithubClient(options?: { delayMs?: number }): {
  client: GithubFeedbackClient;
  statusCalls: CreateCommitStatusInput[];
  createCommentCalls: CreateIssueCommentInput[];
  updateCommentCalls: UpdateIssueCommentInput[];
  setNextStatusError(err: Error | null): void;
  setNextCreateCommentError(err: Error | null): void;
  setNextUpdateCommentError(err: Error | null): void;
} {
  let nextCommentId = 5000;
  let nextStatusError: Error | null = null;
  let nextCreateCommentError: Error | null = null;
  let nextUpdateCommentError: Error | null = null;

  const statusCalls: CreateCommitStatusInput[] = [];
  const createCommentCalls: CreateIssueCommentInput[] = [];
  const updateCommentCalls: UpdateIssueCommentInput[] = [];

  async function maybeDelay(): Promise<void> {
    if (options?.delayMs !== undefined && options.delayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, options.delayMs));
    }
  }

  return {
    statusCalls,
    createCommentCalls,
    updateCommentCalls,
    setNextStatusError(err) {
      nextStatusError = err;
    },
    setNextCreateCommentError(err) {
      nextCreateCommentError = err;
    },
    setNextUpdateCommentError(err) {
      nextUpdateCommentError = err;
    },
    client: {
      async createCommitStatus(input: CreateCommitStatusInput): Promise<void> {
        await maybeDelay();
        if (nextStatusError !== null) {
          const err = nextStatusError;
          nextStatusError = null;
          throw err;
        }
        statusCalls.push(input);
      },
      async createIssueComment(input: CreateIssueCommentInput): Promise<IssueCommentResult> {
        await maybeDelay();
        if (nextCreateCommentError !== null) {
          const err = nextCreateCommentError;
          nextCreateCommentError = null;
          throw err;
        }
        createCommentCalls.push(input);
        nextCommentId += 1;
        return { id: nextCommentId };
      },
      async updateIssueComment(input: UpdateIssueCommentInput): Promise<IssueCommentResult> {
        await maybeDelay();
        if (nextUpdateCommentError !== null) {
          const err = nextUpdateCommentError;
          nextUpdateCommentError = null;
          throw err;
        }
        updateCommentCalls.push(input);
        return { id: input.commentId };
      },
    },
  };
}

function createCapturingLogger(): {
  logger: SyncFeedbackLogger;
  entries: Array<{ level: 'info' | 'warn' | 'error'; obj: Record<string, unknown>; msg?: string }>;
} {
  const entries: Array<{
    level: 'info' | 'warn' | 'error';
    obj: Record<string, unknown>;
    msg?: string;
  }> = [];
  return {
    entries,
    logger: {
      info: (obj, msg) => entries.push({ level: 'info', obj, msg }),
      warn: (obj, msg) => entries.push({ level: 'warn', obj, msg }),
      error: (obj, msg) => entries.push({ level: 'error', obj, msg }),
    },
  };
}

describe('syncFeedback', () => {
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

  async function seedSubmission(overrides?: {
    repo?: string;
    config?: Record<string, unknown>;
    status?: 'queued' | 'running' | 'completed' | 'failed' | 'timed_out' | 'error';
    prNumber?: number;
    commitSha?: string;
    scoreBreakdown?: unknown;
    withResult?: boolean;
    createdAt?: Date;
  }) {
    const challenge = await db.challenge.create({
      data: {
        name: 'Node CRUD',
        repo: overrides?.repo ?? 'acme-org/challenge-repo',
        runnerType: 'node-crud',
        config: overrides?.config ?? {},
      },
    });
    const candidate = await db.candidate.create({
      data: { githubUsername: `cand-${randomUUID()}` },
    });
    const submission = await db.submission.create({
      data: {
        challengeId: challenge.id,
        candidateId: candidate.id,
        prNumber: overrides?.prNumber ?? 12,
        commitSha: overrides?.commitSha ?? '0123456789abcdef0123456789abcdef01234567',
        status: overrides?.status ?? 'running',
        ...(overrides?.createdAt !== undefined ? { createdAt: overrides.createdAt } : {}),
      },
    });

    if (overrides?.status === 'completed' && overrides?.withResult !== false) {
      const run = await db.gradingRun.create({
        data: {
          submissionId: submission.id,
          status: 'completed',
          startedAt: new Date(),
          finishedAt: new Date(),
        },
      });
      await db.result.create({
        data: {
          runId: run.id,
          testsPassed: 2,
          testsTotal: 3,
          quality: {},
          scoreTotal: 87.5,
          scoreBreakdown: overrides?.scoreBreakdown ?? makeValidScore(),
        },
      });
    }

    return { challenge, candidate, submission };
  }

  it('posts pending status for a running submission and records submission_statuses without a comment', async () => {
    const { submission } = await seedSubmission({ status: 'running' });
    const fake = createFakeGithubClient();
    const { logger } = createCapturingLogger();

    const outcome = await syncFeedback({ db, github: fake.client, logger }, submission.id);

    expect(outcome).toBe('posted');
    expect(fake.statusCalls).toEqual([
      {
        owner: 'acme-org',
        repo: 'challenge-repo',
        sha: submission.commitSha,
        state: 'pending',
        description: 'Automated review in progress',
        context: STATUS_CONTEXT,
      },
    ]);
    expect(fake.createCommentCalls).toHaveLength(0);
    expect(fake.updateCommentCalls).toHaveLength(0);

    const statusRow = await db.submissionStatusRecord.findUnique({
      where: { submissionId: submission.id },
    });
    expect(statusRow?.state).toBe('pending');
  });

  it('posts success status and creates one PR comment without numeric score for a completed submission', async () => {
    const { challenge, submission } = await seedSubmission({
      status: 'completed',
      scoreBreakdown: makeValidScore(87.5),
    });
    const fake = createFakeGithubClient();
    const { logger } = createCapturingLogger();

    const outcome = await syncFeedback({ db, github: fake.client, logger }, submission.id);

    expect(outcome).toBe('posted');
    expect(fake.statusCalls).toHaveLength(1);
    expect(fake.statusCalls[0]?.state).toBe('success');
    expect(fake.createCommentCalls).toHaveLength(1);
    const body = fake.createCommentCalls[0]?.body ?? '';
    expect(body.startsWith(`${COMMENT_MARKER}\n`)).toBe(true);
    expect(body).not.toContain('87.5');

    const prComment = await db.prComment.findUnique({
      where: { challengeId_prNumber: { challengeId: challenge.id, prNumber: 12 } },
    });
    expect(prComment).not.toBeNull();
    expect(Number(prComment?.commentId)).toBe(5001);
  });

  it('posts nothing when running the same completed sync a second time (0 GitHub calls)', async () => {
    const { submission } = await seedSubmission({ status: 'completed' });
    const fake = createFakeGithubClient();
    const { logger } = createCapturingLogger();

    expect(await syncFeedback({ db, github: fake.client, logger }, submission.id)).toBe('posted');
    expect(await syncFeedback({ db, github: fake.client, logger }, submission.id)).toBe(
      'unchanged',
    );

    expect(fake.statusCalls).toHaveLength(1);
    expect(fake.createCommentCalls).toHaveLength(1);
    expect(fake.updateCommentCalls).toHaveLength(0);
  });

  it('enforces monotonic status: does not overwrite recorded success with pending', async () => {
    const { submission } = await seedSubmission({ status: 'running' });
    await db.submissionStatusRecord.create({
      data: { submissionId: submission.id, state: 'success' },
    });

    const fake = createFakeGithubClient();
    const { logger } = createCapturingLogger();

    const outcome = await syncFeedback({ db, github: fake.client, logger }, submission.id);
    expect(outcome).toBe('unchanged');
    expect(fake.statusCalls).toHaveLength(0);

    const row = await db.submissionStatusRecord.findUnique({
      where: { submissionId: submission.id },
    });
    expect(row?.state).toBe('success');
  });

  it('posts nothing for a queued submission', async () => {
    const { submission } = await seedSubmission({ status: 'queued' });
    const fake = createFakeGithubClient();
    const { logger } = createCapturingLogger();

    const outcome = await syncFeedback({ db, github: fake.client, logger }, submission.id);
    expect(outcome).toBe('skipped');
    expect(fake.statusCalls).toHaveLength(0);
    expect(fake.createCommentCalls).toHaveLength(0);
  });

  describe('not_evaluated cases', () => {
    for (const status of ['error', 'timed_out', 'failed'] as const) {
      it(`posts error status and apology comment for ${status} submission`, async () => {
        const { submission } = await seedSubmission({ status });
        const fake = createFakeGithubClient();
        const { logger } = createCapturingLogger();

        const outcome = await syncFeedback({ db, github: fake.client, logger }, submission.id);
        expect(outcome).toBe('posted');
        expect(fake.statusCalls[0]?.state).toBe('error');
        expect(fake.createCommentCalls[0]?.body).toContain(
          'This submission could not be evaluated automatically. A reviewer will follow up.',
        );
      });
    }

    it('posts error status and apology comment for completed submission without a result', async () => {
      const { submission } = await seedSubmission({ status: 'completed', withResult: false });
      const fake = createFakeGithubClient();
      const { logger } = createCapturingLogger();

      const outcome = await syncFeedback({ db, github: fake.client, logger }, submission.id);
      expect(outcome).toBe('posted');
      expect(fake.statusCalls[0]?.state).toBe('error');
      expect(fake.createCommentCalls[0]?.body).toContain(
        'This submission could not be evaluated automatically. A reviewer will follow up.',
      );
    });

    it('posts error status and apology comment with warn for completed submission with invalid breakdown', async () => {
      const { submission } = await seedSubmission({
        status: 'completed',
        scoreBreakdown: { broken: true },
      });
      const fake = createFakeGithubClient();
      const { logger, entries } = createCapturingLogger();

      const outcome = await syncFeedback({ db, github: fake.client, logger }, submission.id);
      expect(outcome).toBe('posted');
      expect(fake.statusCalls[0]?.state).toBe('error');
      expect(entries.some((e) => e.level === 'warn')).toBe(true);
    });
  });

  it('handles two submissions on the same PR: older finishing after newer skips comment, newest updates in place', async () => {
    const challenge = await db.challenge.create({
      data: { name: 'Node CRUD', repo: 'acme/repo', runnerType: 'node-crud', config: {} },
    });
    const candidate = await db.candidate.create({
      data: { githubUsername: `cand-${randomUUID()}` },
    });

    const sub1 = await db.submission.create({
      data: {
        challengeId: challenge.id,
        candidateId: candidate.id,
        prNumber: 42,
        commitSha: '1'.repeat(40),
        status: 'completed',
        createdAt: new Date('2026-01-01T10:00:00Z'),
      },
    });
    const run1 = await db.gradingRun.create({
      data: { submissionId: sub1.id, status: 'completed', startedAt: new Date() },
    });
    await db.result.create({
      data: {
        runId: run1.id,
        testsPassed: 2,
        testsTotal: 3,
        quality: {},
        scoreTotal: 80,
        scoreBreakdown: makeValidScore(80),
      },
    });

    const sub2 = await db.submission.create({
      data: {
        challengeId: challenge.id,
        candidateId: candidate.id,
        prNumber: 42,
        commitSha: '2'.repeat(40),
        status: 'completed',
        createdAt: new Date('2026-01-01T10:05:00Z'),
      },
    });
    const run2 = await db.gradingRun.create({
      data: { submissionId: sub2.id, status: 'completed', startedAt: new Date() },
    });
    await db.result.create({
      data: {
        runId: run2.id,
        testsPassed: 2,
        testsTotal: 3,
        quality: {},
        scoreTotal: 87.5,
        scoreBreakdown: makeValidScore(87.5),
      },
    });

    const fake = createFakeGithubClient();
    const { logger } = createCapturingLogger();

    // First, newest submission (sub2) syncs and creates the single PR comment.
    await syncFeedback({ db, github: fake.client, logger }, sub2.id);
    // Older submission (sub1) finishes after sub2: posts its own status on its own sha, skips comment.
    await syncFeedback({ db, github: fake.client, logger }, sub1.id);

    // When a third/newer commit arrives (or sub2 is reset and re-synced), it updates the existing comment in place.
    await db.submissionStatusRecord.delete({ where: { submissionId: sub2.id } });
    await syncFeedback({ db, github: fake.client, logger }, sub2.id);

    expect(fake.createCommentCalls).toHaveLength(1);
    expect(fake.updateCommentCalls).toHaveLength(1);
    expect(fake.statusCalls.map((c) => c.sha)).toEqual([
      '2'.repeat(40),
      '1'.repeat(40),
      '2'.repeat(40),
    ]);

    const rows = await db.prComment.findMany({
      where: { challengeId: challenge.id, prNumber: 42 },
    });
    expect(rows).toHaveLength(1);
  });

  it('recreates a deleted comment when updateIssueComment fails with not_found', async () => {
    const { challenge, submission } = await seedSubmission({ status: 'completed' });
    await db.prComment.create({
      data: { challengeId: challenge.id, prNumber: 12, commentId: 999n },
    });

    const fake = createFakeGithubClient();
    fake.setNextUpdateCommentError(
      new GithubApiError({ kind: 'not_found', status: 404, retryable: false }),
    );
    const { logger } = createCapturingLogger();

    const outcome = await syncFeedback({ db, github: fake.client, logger }, submission.id);
    expect(outcome).toBe('posted');
    expect(fake.createCommentCalls).toHaveLength(1);

    const row = await db.prComment.findUnique({
      where: { challengeId_prNumber: { challengeId: challenge.id, prNumber: 12 } },
    });
    expect(Number(row?.commentId)).toBe(5001);
  });

  it('creates only one comment and one pr_comments row under concurrent syncs', async () => {
    const { challenge, submission } = await seedSubmission({ status: 'completed' });
    const fake = createFakeGithubClient({ delayMs: 20 });
    const { logger } = createCapturingLogger();

    await Promise.all([
      syncFeedback({ db, github: fake.client, logger }, submission.id),
      syncFeedback({ db, github: fake.client, logger }, submission.id),
      syncFeedback({ db, github: fake.client, logger }, submission.id),
    ]);

    expect(fake.createCommentCalls).toHaveLength(1);
    const rows = await db.prComment.findMany({
      where: { challengeId: challenge.id, prNumber: 12 },
    });
    expect(rows).toHaveLength(1);
  });

  describe('feedback modes and invalid challenge feedback config', () => {
    it('status_only posts status and no comment', async () => {
      const { submission } = await seedSubmission({
        status: 'completed',
        config: { feedback: { mode: 'status_only' } },
      });
      const fake = createFakeGithubClient();
      const { logger } = createCapturingLogger();

      expect(await syncFeedback({ db, github: fake.client, logger }, submission.id)).toBe('posted');
      expect(fake.statusCalls).toHaveLength(1);
      expect(fake.createCommentCalls).toHaveLength(0);
    });

    it('off posts nothing', async () => {
      const { submission } = await seedSubmission({
        status: 'completed',
        config: { feedback: { mode: 'off' } },
      });
      const fake = createFakeGithubClient();
      const { logger } = createCapturingLogger();

      expect(await syncFeedback({ db, github: fake.client, logger }, submission.id)).toBe(
        'skipped',
      );
      expect(fake.statusCalls).toHaveLength(0);
      expect(fake.createCommentCalls).toHaveLength(0);
    });

    it('summary and detailed modes differ in rendered comment', async () => {
      const s1 = await seedSubmission({
        status: 'completed',
        repo: 'acme/summary-repo',
        config: { feedback: { mode: 'summary' } },
      });
      const s2 = await seedSubmission({
        status: 'completed',
        repo: 'acme/detailed-repo',
        config: { feedback: { mode: 'detailed' } },
      });
      const fake1 = createFakeGithubClient();
      const fake2 = createFakeGithubClient();
      const { logger } = createCapturingLogger();

      await syncFeedback({ db, github: fake1.client, logger }, s1.submission.id);
      await syncFeedback({ db, github: fake2.client, logger }, s2.submission.id);

      expect(fake1.createCommentCalls[0]?.body).not.toContain('req-health');
      expect(fake2.createCommentCalls[0]?.body).toContain('req-health');
    });

    it('invalid feedback config posts nothing and logs warn with challenge id only', async () => {
      const { challenge, submission } = await seedSubmission({
        status: 'completed',
        config: { feedback: { mode: 'invalid_CANARY_mode' } },
      });
      const fake = createFakeGithubClient();
      const { logger, entries } = createCapturingLogger();

      expect(await syncFeedback({ db, github: fake.client, logger }, submission.id)).toBe(
        'skipped',
      );
      expect(fake.statusCalls).toHaveLength(0);
      expect(fake.createCommentCalls).toHaveLength(0);
      const warn = entries.find((e) => e.level === 'warn');
      expect(warn?.obj.challengeId).toBe(challenge.id);
      expect(JSON.stringify(entries)).not.toContain('invalid_CANARY_mode');
    });
  });

  describe('retryable vs non-retryable GitHub errors', () => {
    const retryableCases = [
      new GithubApiError({
        kind: 'rate_limited',
        status: 429,
        retryAfterSeconds: 30,
        retryable: true,
      }),
      new GithubApiError({ kind: 'server_error', status: 502, retryable: true }),
      new GithubApiError({ kind: 'network', retryable: true }),
      new GithubApiError({ kind: 'timeout', retryable: true }),
    ];

    for (const err of retryableCases) {
      it(`rethrows retryable ${err.kind}, writes no tracking row, and recovers on retry`, async () => {
        const { submission } = await seedSubmission({ status: 'completed' });
        const fake = createFakeGithubClient();
        fake.setNextStatusError(err);
        const { logger } = createCapturingLogger();

        await expect(syncFeedback({ db, github: fake.client, logger }, submission.id)).rejects.toBe(
          err,
        );
        expect(
          await db.submissionStatusRecord.findUnique({ where: { submissionId: submission.id } }),
        ).toBeNull();

        const outcome = await syncFeedback({ db, github: fake.client, logger }, submission.id);
        expect(outcome).toBe('posted');
        expect(
          (await db.submissionStatusRecord.findUnique({ where: { submissionId: submission.id } }))
            ?.state,
        ).toBe('success');
      });
    }

    const nonRetryableCases = [
      new GithubApiError({ kind: 'permission_denied', status: 403, retryable: false }),
      new GithubApiError({ kind: 'unauthorized', status: 401, retryable: false }),
      new GithubApiError({ kind: 'validation_failed', status: 422, retryable: false }),
    ];

    for (const err of nonRetryableCases) {
      it(`swallows non-retryable ${err.kind}, returns skipped, logs error, and writes no tracking row`, async () => {
        const { submission } = await seedSubmission({ status: 'completed' });
        const fake = createFakeGithubClient();
        fake.setNextStatusError(err);
        const { logger, entries } = createCapturingLogger();

        const outcome = await syncFeedback({ db, github: fake.client, logger }, submission.id);
        expect(outcome).toBe('skipped');
        expect(
          await db.submissionStatusRecord.findUnique({ where: { submissionId: submission.id } }),
        ).toBeNull();
        expect(entries.some((e) => e.level === 'error' && e.obj.kind === err.kind)).toBe(true);
      });
    }
  });

  describe('invalid inputs', () => {
    it('skips non-UUID submissionId without GitHub calls', async () => {
      const fake = createFakeGithubClient();
      const { logger } = createCapturingLogger();
      expect(await syncFeedback({ db, github: fake.client, logger }, 'abc')).toBe('skipped');
      expect(fake.statusCalls).toHaveLength(0);
    });

    it('skips SQL-looking submissionId without GitHub calls', async () => {
      const fake = createFakeGithubClient();
      const { logger } = createCapturingLogger();
      expect(await syncFeedback({ db, github: fake.client, logger }, "1' OR '1'='1")).toBe(
        'skipped',
      );
      expect(fake.statusCalls).toHaveLength(0);
    });

    it('skips invalid challenge.repo without GitHub calls', async () => {
      const { submission } = await seedSubmission({ repo: 'invalid-repo-slug', status: 'running' });
      const fake = createFakeGithubClient();
      const { logger } = createCapturingLogger();
      expect(await syncFeedback({ db, github: fake.client, logger }, submission.id)).toBe(
        'skipped',
      );
      expect(fake.statusCalls).toHaveLength(0);
    });

    it('skips 39-character sha without GitHub calls', async () => {
      const { submission } = await seedSubmission({
        commitSha: 'a'.repeat(39),
        status: 'running',
      });
      const fake = createFakeGithubClient();
      const { logger } = createCapturingLogger();
      expect(await syncFeedback({ db, github: fake.client, logger }, submission.id)).toBe(
        'skipped',
      );
      expect(fake.statusCalls).toHaveLength(0);
    });
  });

  it('logs and recorded calls contain no tokens, keys, score, or comment body payloads', async () => {
    const { submission } = await seedSubmission({
      status: 'completed',
      scoreBreakdown: makeValidScore(87.5),
    });
    const fake = createFakeGithubClient();
    const { logger, entries } = createCapturingLogger();

    await syncFeedback({ db, github: fake.client, logger }, submission.id);

    const logSurface = JSON.stringify(entries);
    expect(logSurface).not.toContain(COMMENT_MARKER);
    expect(logSurface).not.toContain('87.5');
    expect(logSurface).not.toContain('Automated review');
    expect(logSurface).not.toContain('BEGIN PRIVATE KEY');
    expect(logSurface).not.toContain('ghs_');
  });
});
