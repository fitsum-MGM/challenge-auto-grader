import {
  InvalidStatusTransitionError,
  SubmissionNotFoundError,
  createSubmissionRepository,
  type Prisma,
  type PrismaClient,
  type SubmissionRepository,
} from '@grader/db';
import { TransientHandlerError, type HandlerResult, type SubmissionHandler } from './handler.js';
import { explainFailures } from './failure-explanation.js';
import { geminiModel } from './gemini.js';
import { runSimilarityCheckSafely } from './similarity-job.js';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DEFAULT_JOB_TIMEOUT_MS = 300_000;
const STATE_CHANGE_HOOK_TIMEOUT_MS = 2000;

export interface ProcessSubmissionLogger {
  info(obj: Record<string, unknown>, msg?: string): void;
  warn(obj: Record<string, unknown>, msg?: string): void;
  error(obj: Record<string, unknown>, msg?: string): void;
}

export interface ProcessSubmissionDeps {
  db: PrismaClient;
  handler: SubmissionHandler;
  logger: ProcessSubmissionLogger;
  attempt?: number;
  attemptsMade?: number;
  maxAttempts?: number;
  jobTimeoutMs?: number;
  onStateChange?: (submissionId: string) => Promise<void>;
}

export type ProcessOutcome = 'processed' | 'skipped';

function extractSubmissionId(rawJobData: unknown): string | null {
  if (typeof rawJobData !== 'object' || rawJobData === null || Array.isArray(rawJobData)) {
    return null;
  }

  const candidate = (rawJobData as { submissionId?: unknown }).submissionId;
  if (typeof candidate !== 'string' || !UUID_REGEX.test(candidate)) {
    return null;
  }

  return candidate;
}

async function tryRecoverRunningSubmission(
  db: PrismaClient,
  submissionRepo: SubmissionRepository,
  submissionId: string,
  callStartedAt: Date,
  logger: ProcessSubmissionLogger,
): Promise<boolean> {
  const existing = await db.submission.findUnique({
    where: { id: submissionId },
    select: { status: true },
  });
  if (!existing || existing.status !== 'running') {
    return false;
  }

  // Only recover runs that started before this invocation began (not a concurrent in-flight claim).
  const openRuns = await db.gradingRun.findMany({
    where: {
      submissionId,
      status: 'running',
      finishedAt: null,
      startedAt: { lt: callStartedAt },
    },
    select: { id: true },
  });
  if (openRuns.length === 0) {
    return false;
  }

  await db.gradingRun.updateMany({
    where: {
      id: { in: openRuns.map((r) => r.id) },
      status: 'running',
    },
    data: {
      status: 'error',
      finishedAt: new Date(),
      failureReason: 'abandoned',
    },
  });

  try {
    await submissionRepo.transitionStatus(submissionId, 'queued');
    await submissionRepo.transitionStatus(submissionId, 'running');
  } catch (err: unknown) {
    if (err instanceof InvalidStatusTransitionError || err instanceof SubmissionNotFoundError) {
      return false;
    }
    throw err;
  }

  logger.warn(
    { submissionId, abandonedRuns: openRuns.length },
    'Recovered stalled running submission',
  );
  return true;
}

type HandlerExecution =
  | { kind: 'result'; result: HandlerResult }
  | { kind: 'timed_out' }
  | { kind: 'error'; err: unknown };

async function runHandlerWithTimeout(
  handler: SubmissionHandler,
  submissionId: string,
  runId: string,
  timeoutMs: number,
): Promise<HandlerExecution> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;

  // Note: aborting the signal notifies cooperative handlers; the future sandbox phase will kill runaway processes.
  const handlerPromise = handler({
    submissionId,
    runId,
    signal: controller.signal,
  }).then(
    (result): HandlerExecution => ({ kind: 'result', result }),
    (err: unknown): HandlerExecution => ({ kind: 'error', err }),
  );

  // Prevent unhandled rejection if the handler rejects after timeout has already won the race.
  void handlerPromise.catch(() => undefined);

  const timeoutPromise = new Promise<HandlerExecution>((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve({ kind: 'timed_out' });
    }, timeoutMs);
  });

  try {
    return await Promise.race([handlerPromise, timeoutPromise]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

async function finalizeRunAndSubmission(
  deps: ProcessSubmissionDeps,
  submissionRepo: SubmissionRepository,
  submissionId: string,
  runId: string,
  result: HandlerResult,
  nextSubmissionStatus: HandlerResult['outcome'] | 'queued' = result.outcome,
): Promise<'finalized' | 'skipped'> {
  if (result.scored !== undefined) {
    const scored = result.scored;
    const txOutcome = await deps.db.$transaction(async (tx) => {
      const runUpdate = await tx.gradingRun.updateMany({
        where: { id: runId, status: 'running' },
        data: {
          status: result.outcome,
          finishedAt: new Date(),
          failureReason: result.failureReason ?? null,
        },
      });

      if (runUpdate.count === 0) {
        return 'skipped' as const;
      }

      await tx.result.create({
        data: {
          runId,
          testsPassed: scored.result.tests.passed,
          testsTotal: scored.result.tests.total,
          quality: scored.quality,
          scoreTotal: scored.result.total,
          scoreBreakdown: scored.result,
          logReference: null,
          ...(scored.fingerprints !== undefined
            ? { fingerprints: scored.fingerprints as unknown as Prisma.InputJsonValue }
            : {}),
        },
      });

      return 'finalized' as const;
    });

    if (txOutcome === 'skipped') {
      deps.logger.warn(
        { submissionId, runId, outcome: 'skipped', reason: 'run_abandoned' },
        'Skipped finalizing abandoned grading run',
      );
      return 'skipped';
    }
  } else {
    const runUpdate = await deps.db.gradingRun.updateMany({
      where: { id: runId, status: 'running' },
      data: {
        status: result.outcome,
        finishedAt: new Date(),
        failureReason: result.failureReason ?? null,
      },
    });

    if (runUpdate.count === 0) {
      deps.logger.warn(
        { submissionId, runId, outcome: 'skipped', reason: 'run_abandoned' },
        'Skipped finalizing abandoned grading run',
      );
      return 'skipped';
    }
  }

  try {
    await submissionRepo.transitionStatus(submissionId, nextSubmissionStatus);
  } catch (err: unknown) {
    // Restore run status to running if submission transition fails so retry/reconciler sees consistent state.
    await deps.db.gradingRun.updateMany({
      where: { id: runId, status: result.outcome },
      data: { status: 'running', finishedAt: null, failureReason: null },
    });
    throw err;
  }

  return 'finalized';
}

async function notifyStateChange(deps: ProcessSubmissionDeps, submissionId: string): Promise<void> {
  if (deps.onStateChange === undefined) {
    return;
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  const hookPromise = Promise.resolve()
    .then(() => deps.onStateChange!(submissionId))
    .catch((err: unknown) => {
      deps.logger.warn(
        {
          submissionId,
          errorType: err instanceof Error ? err.name : 'Error',
        },
        'State change hook failed',
      );
    });

  const timeoutPromise = new Promise<void>((resolve) => {
    timer = setTimeout(() => {
      deps.logger.warn({ submissionId }, 'State change hook timed out');
      resolve();
    }, STATE_CHANGE_HOOK_TIMEOUT_MS);
  });

  try {
    await Promise.race([hookPromise, timeoutPromise]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

/**
 * Claim a queued submission (recovering stalled runs if needed), record a grading run,
 * invoke the handler with a deadline, and persist the outcome or schedule retry.
 * Never logs handler error messages, payloads, or Redis URLs.
 */
export async function processSubmission(
  deps: ProcessSubmissionDeps,
  rawJobData: unknown,
): Promise<ProcessOutcome> {
  const callStartedAt = new Date();
  const submissionId = extractSubmissionId(rawJobData);
  if (!submissionId) {
    deps.logger.warn(
      { outcome: 'skipped', reason: 'invalid_job_data' },
      'Skipped invalid job data',
    );
    return 'skipped';
  }

  const submissionRepo = createSubmissionRepository(deps.db);

  try {
    await submissionRepo.transitionStatus(submissionId, 'running');
  } catch (err: unknown) {
    if (err instanceof SubmissionNotFoundError) {
      deps.logger.info(
        { submissionId, outcome: 'skipped', reason: err.name },
        'Skipped submission claim',
      );
      return 'skipped';
    }
    if (err instanceof InvalidStatusTransitionError) {
      const recovered = await tryRecoverRunningSubmission(
        deps.db,
        submissionRepo,
        submissionId,
        callStartedAt,
        deps.logger,
      );
      if (!recovered) {
        deps.logger.info(
          { submissionId, outcome: 'skipped', reason: err.name },
          'Skipped submission claim',
        );
        return 'skipped';
      }
    } else {
      throw err;
    }
  }

  const existingRunCount = await deps.db.gradingRun.count({ where: { submissionId } });
  const attempt = deps.attempt ?? existingRunCount + 1;

  const run = await deps.db.gradingRun.create({
    data: {
      submissionId,
      status: 'running',
      startedAt: new Date(),
      attempt,
    },
  });

  await notifyStateChange(deps, submissionId);

  const timeoutMs = deps.jobTimeoutMs ?? DEFAULT_JOB_TIMEOUT_MS;
  const execution = await runHandlerWithTimeout(deps.handler, submissionId, run.id, timeoutMs);

  const attemptsMade = deps.attemptsMade ?? 0;
  const maxAttempts = deps.maxAttempts ?? 1;

  if (execution.kind === 'timed_out') {
    deps.logger.warn({ submissionId, runId: run.id, outcome: 'timed_out' }, 'Submission timed out');
    const finalized = await finalizeRunAndSubmission(deps, submissionRepo, submissionId, run.id, {
      outcome: 'timed_out',
    });
    if (finalized === 'finalized') {
      await notifyStateChange(deps, submissionId);
    }
    return finalized === 'skipped' ? 'skipped' : 'processed';
  }

  if (execution.kind === 'error') {
    const err = execution.err;
    const errorClassName = err instanceof Error ? err.name : 'Error';

    if (err instanceof TransientHandlerError && attemptsMade + 1 < maxAttempts) {
      deps.logger.warn(
        { submissionId, runId: run.id, errorType: errorClassName, attempt, maxAttempts },
        'Transient handler failure, scheduling retry',
      );
      const finalized = await finalizeRunAndSubmission(
        deps,
        submissionRepo,
        submissionId,
        run.id,
        {
          outcome: 'error',
          failureReason: 'TransientHandlerError',
        },
        'queued',
      );
      if (finalized === 'skipped') {
        return 'skipped';
      }
      throw err;
    }

    deps.logger.error(
      { submissionId, runId: run.id, errorType: errorClassName },
      'Submission handler threw an error',
    );
    const finalized = await finalizeRunAndSubmission(deps, submissionRepo, submissionId, run.id, {
      outcome: 'error',
      failureReason: errorClassName,
    });
    if (finalized === 'finalized') {
      await notifyStateChange(deps, submissionId);
    }
    return finalized === 'skipped' ? 'skipped' : 'processed';
  }

  const finalized = await finalizeRunAndSubmission(
    deps,
    submissionRepo,
    submissionId,
    run.id,
    execution.result,
  );
  if (finalized === 'skipped') {
    return 'skipped';
  }

  if (
    execution.result.outcome === 'completed' &&
    execution.result.scored?.fingerprints !== undefined
  ) {
    await runSimilarityCheckSafely({
      db: deps.db,
      submissionId,
      runId: run.id,
      profile: execution.result.scored.fingerprints,
      logger: deps.logger,
    });
  }

  await notifyStateChange(deps, submissionId);

  // After feedback is queued, so a slow model never delays it. Never changes the score.
  const explain = execution.result.scored?.explain;
  const apiKey = process.env.GEMINI_API_KEY;
  if (explain && apiKey) {
    try {
      const items = await explainFailures(
        explain.checks,
        explain.files,
        geminiModel(apiKey, process.env.GEMINI_MODEL),
      );
      if (items.length > 0) {
        await deps.db.result.update({
          where: { runId: run.id },
          data: { explanations: items as unknown as Prisma.InputJsonValue },
        });
      }
    } catch {
      deps.logger.warn({ submissionId, runId: run.id }, 'Could not save failure explanation');
    }
  }

  deps.logger.info(
    { submissionId, runId: run.id, outcome: execution.result.outcome, attempt },
    'Processed submission',
  );

  return 'processed';
}
