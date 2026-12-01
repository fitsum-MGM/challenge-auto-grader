import {
  InvalidStatusTransitionError,
  SubmissionNotFoundError,
  createSubmissionRepository,
  type PrismaClient,
} from '@grader/db';
import type { HandlerResult, SubmissionHandler } from './handler.js';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface ProcessSubmissionLogger {
  info(obj: Record<string, unknown>, msg?: string): void;
  warn(obj: Record<string, unknown>, msg?: string): void;
  error(obj: Record<string, unknown>, msg?: string): void;
}

export interface ProcessSubmissionDeps {
  db: PrismaClient;
  handler: SubmissionHandler;
  logger: ProcessSubmissionLogger;
  attempt: number;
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

/**
 * Claim a queued submission, record a grading run, invoke the handler, and persist the outcome.
 * Never logs handler error messages, payloads, or Redis URLs.
 */
export async function processSubmission(
  deps: ProcessSubmissionDeps,
  rawJobData: unknown,
): Promise<ProcessOutcome> {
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
    if (err instanceof SubmissionNotFoundError || err instanceof InvalidStatusTransitionError) {
      deps.logger.info(
        { submissionId, outcome: 'skipped', reason: err.name },
        'Skipped submission claim',
      );
      return 'skipped';
    }
    throw err;
  }

  const run = await deps.db.gradingRun.create({
    data: {
      submissionId,
      status: 'running',
      startedAt: new Date(),
      attempt: deps.attempt,
    },
  });

  const controller = new AbortController();
  let result: HandlerResult;
  try {
    result = await deps.handler({
      submissionId,
      runId: run.id,
      signal: controller.signal,
    });
  } catch (err: unknown) {
    // Store/log ONLY the error class name — never the message or stack.
    const errorClassName = err instanceof Error ? err.name : 'Error';
    deps.logger.error(
      { submissionId, runId: run.id, errorType: errorClassName },
      'Submission handler threw an error',
    );
    result = {
      outcome: 'error',
      failureReason: errorClassName,
    };
  }

  // Transition submission before updating the run so a failed status update leaves the run as running.
  await submissionRepo.transitionStatus(submissionId, result.outcome);
  await deps.db.gradingRun.update({
    where: { id: run.id },
    data: {
      status: result.outcome,
      finishedAt: new Date(),
      failureReason: result.failureReason ?? null,
    },
  });

  deps.logger.info(
    { submissionId, runId: run.id, outcome: result.outcome, attempt: deps.attempt },
    'Processed submission',
  );

  return 'processed';
}
