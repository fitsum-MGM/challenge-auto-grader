import { randomUUID } from 'node:crypto';
import {
  assertTestDatabaseUrl,
  createDbClient,
  truncateAllTables,
  type PrismaClient,
} from '@grader/db';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDemoHandler } from './demo-handler.js';
import { TransientHandlerError, type SubmissionHandler } from './handler.js';
import { processSubmission, type ProcessSubmissionLogger } from './process-submission.js';

function createSilentLogger(): ProcessSubmissionLogger {
  return {
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
  };
}

function createCapturingLogger(): {
  logger: ProcessSubmissionLogger;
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

describe('processSubmission', () => {
  let db: PrismaClient;

  beforeAll(() => {
    const dbUrl = assertTestDatabaseUrl(process.env.TEST_DATABASE_URL);
    db = createDbClient(dbUrl);
  });

  beforeEach(async () => {
    await truncateAllTables(db);
  });

  afterAll(async () => {
    await db.$disconnect();
  });

  async function seedSubmission(status: 'queued' | 'running' | 'completed' = 'queued') {
    const challenge = await db.challenge.create({
      data: {
        name: 'Worker Test Challenge',
        repo: `org/repo-${randomUUID()}`,
        runnerType: 'node',
        config: { timeoutSeconds: 60 },
      },
    });
    const candidate = await db.candidate.create({
      data: {
        githubUsername: `cand-${randomUUID().slice(0, 8)}`,
      },
    });
    return db.submission.create({
      data: {
        challengeId: challenge.id,
        candidateId: candidate.id,
        prNumber: 1,
        commitSha: '1111111111111111111111111111111111111111',
        status,
      },
    });
  }

  it('claims a queued submission, creates a run, runs handler once, and marks both completed', async () => {
    const submission = await seedSubmission('queued');
    const handler = vi.fn<SubmissionHandler>().mockResolvedValue({ outcome: 'completed' });

    const outcome = await processSubmission(
      { db, handler, logger: createSilentLogger(), attempt: 2 },
      { submissionId: submission.id },
    );

    expect(outcome).toBe('processed');
    expect(handler).toHaveBeenCalledTimes(1);

    const updatedSubmission = await db.submission.findUniqueOrThrow({
      where: { id: submission.id },
    });
    expect(updatedSubmission.status).toBe('completed');

    const runs = await db.gradingRun.findMany({ where: { submissionId: submission.id } });
    expect(runs).toHaveLength(1);
    expect(runs[0].status).toBe('completed');
    expect(runs[0].attempt).toBe(2);
    expect(runs[0].startedAt).toBeInstanceOf(Date);
    expect(runs[0].finishedAt).toBeInstanceOf(Date);
    expect(runs[0].failureReason).toBeNull();
  });

  it('stores failed status and failureReason when handler returns failed', async () => {
    const submission = await seedSubmission('queued');
    const handler = vi
      .fn<SubmissionHandler>()
      .mockResolvedValue({ outcome: 'failed', failureReason: 'tests_failed' });

    const outcome = await processSubmission(
      { db, handler, logger: createSilentLogger(), attempt: 1 },
      { submissionId: submission.id },
    );

    expect(outcome).toBe('processed');

    const updatedSubmission = await db.submission.findUniqueOrThrow({
      where: { id: submission.id },
    });
    expect(updatedSubmission.status).toBe('failed');

    const runs = await db.gradingRun.findMany({ where: { submissionId: submission.id } });
    expect(runs).toHaveLength(1);
    expect(runs[0].status).toBe('failed');
    expect(runs[0].failureReason).toBe('tests_failed');
    expect(runs[0].finishedAt).toBeInstanceOf(Date);
  });

  it.each(['timed_out', 'error'] as const)(
    'stores %s outcome on both submission and grading run',
    async (handlerOutcome) => {
      const submission = await seedSubmission('queued');
      const handler = vi
        .fn<SubmissionHandler>()
        .mockResolvedValue({ outcome: handlerOutcome, failureReason: handlerOutcome });

      const outcome = await processSubmission(
        { db, handler, logger: createSilentLogger(), attempt: 1 },
        { submissionId: submission.id },
      );

      expect(outcome).toBe('processed');

      const updatedSubmission = await db.submission.findUniqueOrThrow({
        where: { id: submission.id },
      });
      expect(updatedSubmission.status).toBe(handlerOutcome);

      const runs = await db.gradingRun.findMany({ where: { submissionId: submission.id } });
      expect(runs).toHaveLength(1);
      expect(runs[0].status).toBe(handlerOutcome);
    },
  );

  it('records only error class name and never logs or stores handler error message', async () => {
    const submission = await seedSubmission('queued');
    const { logger, entries } = createCapturingLogger();
    const handler = vi.fn<SubmissionHandler>().mockRejectedValue(new Error('secret-token-xyz'));

    const outcome = await processSubmission(
      { db, handler, logger, attempt: 1 },
      { submissionId: submission.id },
    );

    expect(outcome).toBe('processed');

    const updatedSubmission = await db.submission.findUniqueOrThrow({
      where: { id: submission.id },
    });
    expect(updatedSubmission.status).toBe('error');

    const runs = await db.gradingRun.findMany({ where: { submissionId: submission.id } });
    expect(runs).toHaveLength(1);
    expect(runs[0].status).toBe('error');
    expect(runs[0].failureReason).toBe('Error');
    expect(runs[0].failureReason).not.toContain('secret-token-xyz');
    expect(JSON.stringify(entries)).not.toContain('secret-token-xyz');
  });

  it.each(['running', 'completed'] as const)(
    'skips submission already in %s status without creating a run or calling handler',
    async (initialStatus) => {
      const submission = await seedSubmission(initialStatus);
      const handler = vi.fn<SubmissionHandler>().mockResolvedValue({ outcome: 'completed' });

      const outcome = await processSubmission(
        { db, handler, logger: createSilentLogger(), attempt: 1 },
        { submissionId: submission.id },
      );

      expect(outcome).toBe('skipped');
      expect(handler).not.toHaveBeenCalled();

      const runs = await db.gradingRun.findMany({ where: { submissionId: submission.id } });
      expect(runs).toHaveLength(0);
    },
  );

  it('skips an unknown submission id without calling handler', async () => {
    const handler = vi.fn<SubmissionHandler>().mockResolvedValue({ outcome: 'completed' });

    const outcome = await processSubmission(
      { db, handler, logger: createSilentLogger(), attempt: 1 },
      { submissionId: randomUUID() },
    );

    expect(outcome).toBe('skipped');
    expect(handler).not.toHaveBeenCalled();
  });

  it.each([
    ['non-object', 'just-a-string'],
    ['null', null],
    ['missing id', {}],
    ['non-UUID id', { submissionId: 'abc' }],
    ['SQL-looking string', { submissionId: "'; DROP TABLE submissions; --" }],
  ])('skips invalid job data (%s) without querying the database', async (_label, badData) => {
    const handler = vi.fn<SubmissionHandler>();
    const updateManySpy = vi.spyOn(db.submission, 'updateMany');
    const findUniqueSpy = vi.spyOn(db.submission, 'findUnique');
    const createRunSpy = vi.spyOn(db.gradingRun, 'create');

    try {
      const outcome = await processSubmission(
        { db, handler, logger: createSilentLogger(), attempt: 1 },
        badData,
      );

      expect(outcome).toBe('skipped');
      expect(handler).not.toHaveBeenCalled();
      expect(updateManySpy).not.toHaveBeenCalled();
      expect(findUniqueSpy).not.toHaveBeenCalled();
      expect(createRunSpy).not.toHaveBeenCalled();
    } finally {
      updateManySpy.mockRestore();
      findUniqueSpy.mockRestore();
      createRunSpy.mockRestore();
    }
  });

  it('claims atomically when two processSubmission calls run concurrently', async () => {
    const submission = await seedSubmission('queued');
    const handler = vi.fn<SubmissionHandler>().mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
      return { outcome: 'completed' };
    });

    const results = await Promise.all([
      processSubmission(
        { db, handler, logger: createSilentLogger(), attempt: 1 },
        { submissionId: submission.id },
      ),
      processSubmission(
        { db, handler, logger: createSilentLogger(), attempt: 1 },
        { submissionId: submission.id },
      ),
    ]);

    expect(results.sort()).toEqual(['processed', 'skipped']);
    expect(handler).toHaveBeenCalledTimes(1);

    const runs = await db.gradingRun.findMany({ where: { submissionId: submission.id } });
    expect(runs).toHaveLength(1);
  });

  it('rejects and leaves the run row as running if the final status update fails', async () => {
    const submission = await seedSubmission('queued');
    const handler = vi.fn<SubmissionHandler>().mockResolvedValue({ outcome: 'completed' });

    let updateManyCalls = 0;
    const realSubmissionDelegate = db.submission;
    const failingDb = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop === 'submission') {
          return new Proxy(realSubmissionDelegate, {
            get(subTarget, subProp, subReceiver) {
              if (subProp === 'updateMany') {
                return (...args: Parameters<typeof realSubmissionDelegate.updateMany>) => {
                  updateManyCalls += 1;
                  if (updateManyCalls === 2) {
                    return Promise.reject(new Error('Simulated final update failure'));
                  }
                  return realSubmissionDelegate.updateMany(...args);
                };
              }
              return Reflect.get(subTarget, subProp, subReceiver) as unknown;
            },
          });
        }
        return Reflect.get(target, prop, receiver) as unknown;
      },
    });

    await expect(
      processSubmission(
        { db: failingDb, handler, logger: createSilentLogger(), attempt: 1 },
        { submissionId: submission.id },
      ),
    ).rejects.toThrow();

    const runs = await db.gradingRun.findMany({ where: { submissionId: submission.id } });
    expect(runs).toHaveLength(1);
    expect(runs[0].status).toBe('running');
  });

  it('demo handler returns completed and logs the DEMO warning', async () => {
    const { logger, entries } = createCapturingLogger();
    const handler = createDemoHandler({ logger });

    const result = await handler({
      submissionId: randomUUID(),
      runId: randomUUID(),
      signal: new AbortController().signal,
    });

    expect(result).toEqual({ outcome: 'completed' });
    expect(entries.some((e) => e.level === 'warn' && e.msg?.includes('DEMO HANDLER'))).toBe(true);
  });

  it('requeues submission and rejects on TransientHandlerError before the last attempt', async () => {
    const submission = await seedSubmission('queued');
    const handler = vi
      .fn<SubmissionHandler>()
      .mockRejectedValue(new TransientHandlerError('temporary network issue'));

    await expect(
      processSubmission(
        {
          db,
          handler,
          logger: createSilentLogger(),
          attemptsMade: 0,
          maxAttempts: 3,
        },
        { submissionId: submission.id },
      ),
    ).rejects.toThrow(TransientHandlerError);

    const updatedSubmission = await db.submission.findUniqueOrThrow({
      where: { id: submission.id },
    });
    expect(updatedSubmission.status).toBe('queued');

    const runs = await db.gradingRun.findMany({ where: { submissionId: submission.id } });
    expect(runs).toHaveLength(1);
    expect(runs[0].status).toBe('error');
    expect(runs[0].failureReason).toBe('TransientHandlerError');
  });

  it('finalizes as error and resolves on TransientHandlerError on the last attempt', async () => {
    const submission = await seedSubmission('queued');
    const handler = vi
      .fn<SubmissionHandler>()
      .mockRejectedValue(new TransientHandlerError('still failing'));

    const outcome = await processSubmission(
      {
        db,
        handler,
        logger: createSilentLogger(),
        attemptsMade: 2,
        maxAttempts: 3,
      },
      { submissionId: submission.id },
    );

    expect(outcome).toBe('processed');

    const updatedSubmission = await db.submission.findUniqueOrThrow({
      where: { id: submission.id },
    });
    expect(updatedSubmission.status).toBe('error');

    const runs = await db.gradingRun.findMany({ where: { submissionId: submission.id } });
    expect(runs).toHaveLength(1);
    expect(runs[0].status).toBe('error');
    expect(runs[0].failureReason).toBe('TransientHandlerError');
  });

  it('does not retry a permanent error even when attempts remain', async () => {
    const submission = await seedSubmission('queued');
    const handler = vi.fn<SubmissionHandler>().mockRejectedValue(new TypeError('bad input'));

    const outcome = await processSubmission(
      {
        db,
        handler,
        logger: createSilentLogger(),
        attemptsMade: 0,
        maxAttempts: 3,
      },
      { submissionId: submission.id },
    );

    expect(outcome).toBe('processed');

    const updatedSubmission = await db.submission.findUniqueOrThrow({
      where: { id: submission.id },
    });
    expect(updatedSubmission.status).toBe('error');

    const runs = await db.gradingRun.findMany({ where: { submissionId: submission.id } });
    expect(runs).toHaveLength(1);
    expect(runs[0].status).toBe('error');
    expect(runs[0].failureReason).toBe('TypeError');
  });

  it('times out a hanging handler, aborts its signal, and marks run and submission timed_out', async () => {
    const submission = await seedSubmission('queued');
    let observedSignal: AbortSignal | undefined;
    const handler: SubmissionHandler = ({ signal }) => {
      observedSignal = signal;
      return new Promise(() => {
        // Never resolves and ignores abort signal
      });
    };

    const outcome = await processSubmission(
      {
        db,
        handler,
        logger: createSilentLogger(),
        attemptsMade: 0,
        maxAttempts: 3,
        jobTimeoutMs: 300,
      },
      { submissionId: submission.id },
    );

    expect(outcome).toBe('processed');
    expect(observedSignal?.aborted).toBe(true);

    const updatedSubmission = await db.submission.findUniqueOrThrow({
      where: { id: submission.id },
    });
    expect(updatedSubmission.status).toBe('timed_out');

    const runs = await db.gradingRun.findMany({ where: { submissionId: submission.id } });
    expect(runs).toHaveLength(1);
    expect(runs[0].status).toBe('timed_out');
  });

  it('ignores handler completion after timeout has already finalized timed_out', async () => {
    const submission = await seedSubmission('queued');
    let resolveLate!: (value: { outcome: 'completed' }) => void;
    const handler: SubmissionHandler = () =>
      new Promise((resolve) => {
        resolveLate = resolve;
      });

    const outcome = await processSubmission(
      {
        db,
        handler,
        logger: createSilentLogger(),
        jobTimeoutMs: 50,
      },
      { submissionId: submission.id },
    );

    expect(outcome).toBe('processed');
    resolveLate({ outcome: 'completed' });
    await new Promise((resolve) => setTimeout(resolve, 50));

    const updatedSubmission = await db.submission.findUniqueOrThrow({
      where: { id: submission.id },
    });
    expect(updatedSubmission.status).toBe('timed_out');

    const runs = await db.gradingRun.findMany({ where: { submissionId: submission.id } });
    expect(runs).toHaveLength(1);
    expect(runs[0].status).toBe('timed_out');
  });

  it('recovers a running submission with an open run by abandoning the old run and running once', async () => {
    const submission = await seedSubmission('running');
    const oldRun = await db.gradingRun.create({
      data: {
        submissionId: submission.id,
        status: 'running',
        startedAt: new Date(),
        attempt: 1,
      },
    });
    const handler = vi.fn<SubmissionHandler>().mockResolvedValue({ outcome: 'completed' });

    const outcome = await processSubmission(
      { db, handler, logger: createSilentLogger() },
      { submissionId: submission.id },
    );

    expect(outcome).toBe('processed');
    expect(handler).toHaveBeenCalledTimes(1);

    const updatedSubmission = await db.submission.findUniqueOrThrow({
      where: { id: submission.id },
    });
    expect(updatedSubmission.status).toBe('completed');

    const runs = await db.gradingRun.findMany({
      where: { submissionId: submission.id },
      orderBy: { attempt: 'asc' },
    });
    expect(runs).toHaveLength(2);
    expect(runs[0].id).toBe(oldRun.id);
    expect(runs[0].status).toBe('error');
    expect(runs[0].failureReason).toBe('abandoned');
    expect(runs[1].attempt).toBe(2);
    expect(runs[1].status).toBe('completed');
  });

  it('does not allow a late finisher to overwrite a recovered run and logs a warn', async () => {
    const submission = await seedSubmission('queued');
    const { logger: loggerA, entries: entriesA } = createCapturingLogger();

    let startedA!: () => void;
    const aStarted = new Promise<void>((resolve) => {
      startedA = resolve;
    });
    let releaseA!: () => void;
    const aGate = new Promise<void>((resolve) => {
      releaseA = resolve;
    });

    const promiseA = processSubmission(
      {
        db,
        logger: loggerA,
        handler: async () => {
          startedA();
          await aGate;
          return { outcome: 'failed', failureReason: 'late_finisher_should_be_ignored' };
        },
      },
      { submissionId: submission.id },
    );

    await aStarted;

    // Simulate recovery B taking over while A is still blocked.
    await db.gradingRun.updateMany({
      where: { submissionId: submission.id, status: 'running' },
      data: { startedAt: new Date(Date.now() - 1_000) },
    });
    const outcomeB = await processSubmission(
      {
        db,
        logger: createSilentLogger(),
        handler: () => Promise.resolve({ outcome: 'completed' }),
      },
      { submissionId: submission.id },
    );
    expect(outcomeB).toBe('processed');

    // Now let A finish.
    releaseA();
    const outcomeA = await promiseA;
    expect(outcomeA).toBe('skipped');

    const finalSubmission = await db.submission.findUniqueOrThrow({
      where: { id: submission.id },
    });
    expect(finalSubmission.status).toBe('completed');

    const runs = await db.gradingRun.findMany({
      where: { submissionId: submission.id },
      orderBy: { attempt: 'asc' },
    });
    expect(runs).toHaveLength(2);
    expect(runs[0].status).toBe('error');
    expect(runs[0].failureReason).toBe('abandoned');
    expect(runs[1].status).toBe('completed');

    expect(entriesA.some((e) => e.level === 'warn')).toBe(true);
  });

  it('invokes onStateChange after claim and after final transition with committed DB state', async () => {
    const submission = await seedSubmission('queued');
    const observedStatuses: string[] = [];

    const outcome = await processSubmission(
      {
        db,
        logger: createSilentLogger(),
        handler: () => Promise.resolve({ outcome: 'completed' }),
        onStateChange: async (id) => {
          const row = await db.submission.findUniqueOrThrow({ where: { id } });
          observedStatuses.push(row.status);
        },
      },
      { submissionId: submission.id },
    );

    expect(outcome).toBe('processed');
    expect(observedStatuses).toEqual(['running', 'completed']);
  });

  it('does not fail, delay beyond 2 seconds, or retry grading when onStateChange throws or hangs', async () => {
    const sub1 = await seedSubmission('queued');
    const { logger, entries } = createCapturingLogger();

    const throwingOutcome = await processSubmission(
      {
        db,
        logger,
        handler: () => Promise.resolve({ outcome: 'completed' }),
        onStateChange: () => Promise.reject(new Error('redis down')),
      },
      { submissionId: sub1.id },
    );

    expect(throwingOutcome).toBe('processed');
    expect((await db.submission.findUniqueOrThrow({ where: { id: sub1.id } })).status).toBe(
      'completed',
    );
    expect(entries.some((e) => e.level === 'warn')).toBe(true);

    const sub2 = await seedSubmission('queued');
    const startMs = Date.now();
    const hangingOutcome = await processSubmission(
      {
        db,
        logger: createSilentLogger(),
        handler: () => Promise.resolve({ outcome: 'completed' }),
        onStateChange: () => new Promise<void>(() => {}),
      },
      { submissionId: sub2.id },
    );
    const elapsedMs = Date.now() - startMs;

    expect(hangingOutcome).toBe('processed');
    // Two hook calls (claim + finalize) each capped at 2s => ~4s total, well below a 10s hang.
    expect(elapsedMs).toBeLessThan(6000);
    expect((await db.submission.findUniqueOrThrow({ where: { id: sub2.id } })).status).toBe(
      'completed',
    );
  }, 10_000);
});
