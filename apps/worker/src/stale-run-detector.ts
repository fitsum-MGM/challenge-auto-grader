import type { PrismaClient } from '@grader/db';

export const DEFAULT_STALE_RUN_THRESHOLD_MS = 15 * 60 * 1000;
export const DEFAULT_STALE_SWEEP_INTERVAL_MS = 60 * 1000;
export const DEFAULT_STALE_MAX_ATTEMPTS = 3;
const STALE_BATCH_SIZE = 100;

export interface StaleRunQueue {
  enqueue(submissionId: string): Promise<void>;
}

export interface StaleRunLogger {
  info(obj: Record<string, unknown>, msg?: string): void;
  warn(obj: Record<string, unknown>, msg?: string): void;
  error(obj: Record<string, unknown>, msg?: string): void;
}

export interface StaleRunDetectorDeps {
  db: PrismaClient;
  queue: StaleRunQueue;
  logger: StaleRunLogger;
  thresholdMs?: number;
  maxAttempts?: number;
  now?: () => Date;
}

export interface StaleSweepResult {
  recovered: number;
  failed: number;
}

/**
 * Sweep for stale `running` grading_runs whose started_at exceeded `thresholdMs`.
 * Marks them `failed` (`stale_run_recovered`), and either enqueues a recovery
 * attempt (`attempt + 1`) if under `maxAttempts` and no newer active run exists,
 * or marks the parent submission `failed`.
 */
export async function sweepStaleRuns(deps: StaleRunDetectorDeps): Promise<StaleSweepResult> {
  const now = deps.now ? deps.now() : new Date();
  const thresholdMs = deps.thresholdMs ?? DEFAULT_STALE_RUN_THRESHOLD_MS;
  const maxAttempts = deps.maxAttempts ?? DEFAULT_STALE_MAX_ATTEMPTS;
  const cutoff = new Date(now.getTime() - thresholdMs);

  const staleRuns = await deps.db.gradingRun.findMany({
    where: {
      status: 'running',
      finishedAt: null,
      startedAt: { lt: cutoff },
    },
    orderBy: { startedAt: 'asc' },
    take: STALE_BATCH_SIZE,
    select: {
      id: true,
      submissionId: true,
      attempt: true,
      submission: {
        select: {
          challenge: {
            select: {
              repo: true,
            },
          },
        },
      },
    },
  });

  let recovered = 0;
  let failed = 0;

  for (const run of staleRuns) {
    const outcome = await deps.db.$transaction(async (tx) => {
      const updated = await tx.gradingRun.updateMany({
        where: { id: run.id, status: 'running' },
        data: {
          status: 'failed',
          finishedAt: now,
          failureReason: 'stale_run_recovered',
        },
      });

      if (updated.count === 0) {
        return 'skipped' as const;
      }

      const newerActiveRun = await tx.gradingRun.findFirst({
        where: {
          submissionId: run.submissionId,
          status: { in: ['queued', 'running'] },
        },
        select: { id: true },
      });

      if (newerActiveRun !== null) {
        return 'active_run_exists' as const;
      }

      if (run.attempt < maxAttempts) {
        await tx.gradingRun.create({
          data: {
            submissionId: run.submissionId,
            status: 'queued',
            attempt: run.attempt + 1,
          },
        });
        await tx.submission.updateMany({
          where: { id: run.submissionId, status: 'running' },
          data: { status: 'queued' },
        });
        return 'recovered' as const;
      }

      await tx.submission.updateMany({
        where: { id: run.submissionId, status: 'running' },
        data: { status: 'failed' },
      });
      return 'exhausted' as const;
    });

    if (outcome === 'skipped') {
      continue;
    }

    if (outcome === 'recovered') {
      await deps.queue.enqueue(run.submissionId);
      recovered += 1;
    } else if (outcome === 'exhausted') {
      failed += 1;
    }

    deps.logger.warn(
      {
        submission_id: run.submissionId,
        run_id: run.id,
        challenge: run.submission.challenge.repo,
        attempt: run.attempt,
        outcome,
      },
      'Recovered stale running grading run',
    );
  }

  return { recovered, failed };
}

export interface StaleRunDetectorLoop {
  stop(): void;
}

/**
 * Start the background stale-run detector sweep on a fixed interval without overlapping ticks.
 */
export function startStaleRunDetector(
  deps: StaleRunDetectorDeps,
  intervalMs: number = DEFAULT_STALE_SWEEP_INTERVAL_MS,
): StaleRunDetectorLoop {
  let running = false;
  let stopped = false;

  const tick = async (): Promise<void> => {
    if (running || stopped) {
      return;
    }
    running = true;
    try {
      await sweepStaleRuns(deps);
    } catch (err: unknown) {
      deps.logger.error(
        { errorType: err instanceof Error ? err.name : 'Error' },
        'Stale-run detector sweep failed',
      );
    } finally {
      running = false;
    }
  };

  const timer = setInterval(() => {
    void tick();
  }, intervalMs);

  return {
    stop(): void {
      stopped = true;
      clearInterval(timer);
    },
  };
}
