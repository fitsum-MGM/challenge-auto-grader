import { purgeExpiredSubmissions, type PrismaClient, type RetentionPurgeResult } from '@grader/db';

export const DEFAULT_RETENTION_DAYS = 90;
export const DEFAULT_RETENTION_SWEEP_INTERVAL_MS = 24 * 60 * 60 * 1000;

export interface RetentionLogger {
  info(obj: Record<string, unknown>, msg?: string): void;
  warn(obj: Record<string, unknown>, msg?: string): void;
  error(obj: Record<string, unknown>, msg?: string): void;
}

export interface RetentionSweepDeps {
  db: PrismaClient;
  logger: RetentionLogger;
  retentionDays?: number;
  now?: () => Date;
  purge?: typeof purgeExpiredSubmissions;
}

export interface RetentionSweepLoop {
  stop(): void;
}

/**
 * Run a single retention sweep and log the aggregate counts without candidate PII.
 */
export async function runRetentionSweep(deps: RetentionSweepDeps): Promise<RetentionPurgeResult> {
  const purge = deps.purge ?? purgeExpiredSubmissions;
  const retentionDays = deps.retentionDays ?? DEFAULT_RETENTION_DAYS;
  const result = await purge({
    db: deps.db,
    retentionDays,
    now: deps.now,
  });

  deps.logger.info(
    {
      retentionDays,
      deletedSubmissions: result.deletedSubmissions,
      deletedLogs: result.deletedLogs,
      deletedCandidates: result.deletedCandidates,
    },
    'Data retention sweep completed',
  );

  return result;
}

/**
 * Start the periodic data retention sweep on a fixed interval without overlapping ticks.
 */
export function startRetentionSweepLoop(
  deps: RetentionSweepDeps,
  intervalMs: number = DEFAULT_RETENTION_SWEEP_INTERVAL_MS,
): RetentionSweepLoop {
  let running = false;
  let stopped = false;

  const tick = async (): Promise<void> => {
    if (running || stopped) {
      return;
    }
    running = true;
    try {
      await runRetentionSweep(deps);
    } catch (err: unknown) {
      deps.logger.error(
        { errorType: err instanceof Error ? err.name : 'Error' },
        'Data retention sweep failed',
      );
    } finally {
      running = false;
    }
  };

  const timer = setInterval(() => {
    void tick();
  }, intervalMs);
  timer.unref();

  return {
    stop(): void {
      stopped = true;
      clearInterval(timer);
    },
  };
}
