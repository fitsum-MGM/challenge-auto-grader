import { randomUUID } from 'node:crypto';
import {
  assertTestDatabaseUrl,
  createDbClient,
  truncateAllTables,
  type PrismaClient,
} from '@grader/db';
import type {
  CreateCommitStatusInput,
  CreateIssueCommentInput,
  IssueCommentResult,
  UpdateIssueCommentInput,
} from '@grader/github';
import {
  assertTestRedisUrl,
  createFeedbackWorker,
  createSubmissionWorker,
  createTestFeedbackQueue,
  createTestSubmissionQueue,
  type TestFeedbackQueue,
  type TestSubmissionQueue,
} from '@grader/queue';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createDemoHandler } from './demo-handler.js';
import { syncFeedback, type GithubFeedbackClient } from './feedback-sync.js';
import { processSubmission, type ProcessSubmissionLogger } from './process-submission.js';

function createSilentLogger(): ProcessSubmissionLogger {
  return {
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
  };
}

describe('feedback sync end-to-end integration', () => {
  let db: PrismaClient;
  let redisUrl: string;
  let testSubmissionQueue: TestSubmissionQueue;
  let testFeedbackQueue: TestFeedbackQueue;

  beforeAll(() => {
    const dbUrl = assertTestDatabaseUrl(process.env.TEST_DATABASE_URL);
    db = createDbClient(dbUrl);
    redisUrl = assertTestRedisUrl(process.env.TEST_REDIS_URL);
    testSubmissionQueue = createTestSubmissionQueue(redisUrl);
    testFeedbackQueue = createTestFeedbackQueue(redisUrl);
  });

  beforeEach(async () => {
    await truncateAllTables(db);
    await testSubmissionQueue.cleanup();
    await testFeedbackQueue.cleanup();
  });

  afterAll(async () => {
    await testSubmissionQueue.cleanup();
    await testFeedbackQueue.cleanup();
    await testSubmissionQueue.close();
    await testFeedbackQueue.close();
    await db.$disconnect();
  });

  async function seedSubmission() {
    const challenge = await db.challenge.create({
      data: {
        name: 'Node CRUD',
        repo: 'acme-org/challenge-repo',
        runnerType: 'node-crud',
        config: {},
      },
    });
    const candidate = await db.candidate.create({
      data: { githubUsername: `cand-${randomUUID()}` },
    });
    return db.submission.create({
      data: {
        challengeId: challenge.id,
        candidateId: candidate.id,
        prNumber: 21,
        commitSha: 'abcdef0123456789abcdef0123456789abcdef01',
        status: 'queued',
      },
    });
  }

  it('grades a submission with demo handler and syncs monotonic status and single PR comment', async () => {
    const submission = await seedSubmission();
    const statusCalls: CreateCommitStatusInput[] = [];
    const createCommentCalls: CreateIssueCommentInput[] = [];
    const updateCommentCalls: UpdateIssueCommentInput[] = [];

    let resolveFinalSync!: () => void;
    const finalSyncDone = new Promise<void>((resolve) => {
      resolveFinalSync = resolve;
    });

    const fakeGithub: GithubFeedbackClient = {
      createCommitStatus(input) {
        statusCalls.push(input);
        if (input.state === 'error' || input.state === 'success') {
          resolveFinalSync();
        }
        return Promise.resolve();
      },
      createIssueComment(input): Promise<IssueCommentResult> {
        createCommentCalls.push(input);
        return Promise.resolve({ id: 7001 });
      },
      updateIssueComment(input): Promise<IssueCommentResult> {
        updateCommentCalls.push(input);
        return Promise.resolve({ id: input.commentId });
      },
    };

    const logger = createSilentLogger();
    const demoHandler = createDemoHandler({ logger });

    const submissionWorker = createSubmissionWorker({
      redisUrl,
      prefix: testSubmissionQueue.prefix,
      concurrency: 1,
      logger,
      processor: async (data, _attempt, meta) => {
        await processSubmission(
          {
            db,
            handler: async (ctx) => {
              const res = await demoHandler(ctx);
              return {
                ...res,
                scored: {
                  quality: {},
                  result: {
                    scoringVersion: 1,
                    total: 100,
                    partial: true,
                    unmeasured: ['quality', 'documentation'],
                    notes: [],
                    tests: { passed: 1, total: 1 },
                    categories: {
                      functional: {
                        status: 'measured',
                        weight: 50,
                        effectiveWeight: 66.67,
                        score: 100,
                        contribution: 66.67,
                        notes: [],
                        details: {
                          earnedPoints: 2,
                          possiblePoints: 2,
                          tests: [
                            {
                              id: 'req-health',
                              level: 'required',
                              status: 'passed',
                              points: 2,
                              earned: 2,
                            },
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
                  },
                },
              };
            },
            logger,
            attemptsMade: meta.attemptsMade,
            maxAttempts: meta.maxAttempts,
            onStateChange: (id) => testFeedbackQueue.enqueue(id),
          },
          data,
        );
      },
    });

    const feedbackWorker = createFeedbackWorker({
      redisUrl,
      prefix: testFeedbackQueue.prefix,
      concurrency: 1,
      logger,
      processor: async (data) => {
        const submissionId =
          typeof data === 'object' && data !== null && !Array.isArray(data)
            ? (data as { submissionId?: unknown }).submissionId
            : undefined;
        await syncFeedback({ db, github: fakeGithub, logger }, submissionId);
      },
    });

    try {
      await testSubmissionQueue.enqueue(submission.id);
      await finalSyncDone;

      // Allow any trailing duplicate feedback job to drain before assertions.
      await new Promise((resolve) => setTimeout(resolve, 150));

      const finalSub = await db.submission.findUniqueOrThrow({ where: { id: submission.id } });
      expect(finalSub.status).toBe('completed');

      const statusRow = await db.submissionStatusRecord.findUnique({
        where: { submissionId: submission.id },
      });
      expect(statusRow?.state).toBe('success');
      expect(statusCalls.some((c) => c.state === 'success')).toBe(true);
      expect(statusCalls.at(-1)?.state).toBe('success');
      expect(createCommentCalls).toHaveLength(1);
    } finally {
      await submissionWorker.close();
      await feedbackWorker.close();
    }
  }, 15_000);

  it('graceful shutdown closes feedback worker without losing an active job', async () => {
    const submission = await seedSubmission();
    let started!: () => void;
    const jobStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    let releaseJob!: () => void;
    const jobGate = new Promise<void>((resolve) => {
      releaseJob = resolve;
    });
    let finished = false;

    const feedbackWorker = createFeedbackWorker({
      redisUrl,
      prefix: testFeedbackQueue.prefix,
      concurrency: 1,
      logger: createSilentLogger(),
      processor: async () => {
        started();
        await jobGate;
        finished = true;
      },
    });

    await testFeedbackQueue.enqueue(submission.id);
    await jobStarted;

    const closePromise = feedbackWorker.close();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(finished).toBe(false);

    releaseJob();
    await closePromise;
    expect(finished).toBe(true);
  }, 10_000);
});
