import type { PrismaClient } from '@grader/db';

const RECONCILE_BATCH_SIZE = 100;
const ACTIVE_JOB_STATES = new Set([
  'waiting',
  'delayed',
  'active',
  'prioritized',
  'waiting-children',
]);

export interface ReconcilerQueue {
  enqueue(id: string): Promise<void>;
  getSubmissionJobState(id: string): Promise<string | null>;
  removeSubmissionJob(id: string): Promise<void>;
}

export interface ReconcilerLogger {
  info(obj: Record<string, unknown>, msg?: string): void;
  warn(obj: Record<string, unknown>, msg?: string): void;
  error(obj: Record<string, unknown>, msg?: string): void;
}

export interface ReconcileDeps {
  db: PrismaClient;
  queue: ReconcilerQueue;
  now?: () => Date;
  queuedAfterSeconds: number;
  stuckAfterSeconds: number;
  logger: ReconcilerLogger;
}

export interface ReconcileResult {
  requeued: number;
  abandoned: number;
}

/**
 * Sweep for stale queued submissions missing an active BullMQ job and stuck running
 * submissions whose open run exceeded stuckAfterSeconds. Safe to run concurrently.
 */
export async function reconcile(deps: ReconcileDeps): Promise<ReconcileResult> {
  const now = deps.now ? deps.now() : new Date();
  const queuedCutoff = new Date(now.getTime() - deps.queuedAfterSeconds * 1000);
  const stuckCutoff = new Date(now.getTime() - deps.stuckAfterSeconds * 1000);

  let requeued = 0;
  let abandoned = 0;

  const staleQueued = await deps.db.submission.findMany({
    where: {
      status: 'queued',
      createdAt: { lt: queuedCutoff },
    },
    orderBy: { createdAt: 'asc' },
    take: RECONCILE_BATCH_SIZE,
    select: { id: true },
  });

  for (const sub of staleQueued) {
    const state = await deps.queue.getSubmissionJobState(sub.id);
    if (state !== null && ACTIVE_JOB_STATES.has(state)) {
      continue;
    }
    if (state === 'completed' || state === 'failed') {
      await deps.queue.removeSubmissionJob(sub.id);
    }
    await deps.queue.enqueue(sub.id);
    requeued += 1;
  }

  const stuckRuns = await deps.db.gradingRun.findMany({
    where: {
      status: 'running',
      finishedAt: null,
      startedAt: { lt: stuckCutoff },
      submission: { status: 'running' },
    },
    orderBy: { startedAt: 'asc' },
    take: RECONCILE_BATCH_SIZE,
    select: { id: true, submissionId: true },
  });

  for (const run of stuckRuns) {
    const runUpdate = await deps.db.gradingRun.updateMany({
      where: { id: run.id, status: 'running' },
      data: {
        status: 'error',
        finishedAt: now,
        failureReason: 'abandoned',
      },
    });
    if (runUpdate.count > 0) {
      await deps.db.submission.updateMany({
        where: { id: run.submissionId, status: 'running' },
        data: { status: 'error' },
      });
      abandoned += 1;
    }
  }

  deps.logger.info({ requeued, abandoned }, 'Reconciler sweep completed');
  return { requeued, abandoned };
}

export interface ReconcilerLoop {
  stop(): void;
}

/**
 * Run reconcile immediately at startup and on a fixed interval without overlapping runs.
 */
export function startReconcilerLoop(deps: ReconcileDeps, intervalMs: number): ReconcilerLoop {
  let running = false;
  let stopped = false;

  const tick = async (): Promise<void> => {
    if (running || stopped) {
      return;
    }
    running = true;
    try {
      await reconcile(deps);
    } catch (err: unknown) {
      deps.logger.error(
        { errorType: err instanceof Error ? err.name : 'Error' },
        'Reconciler sweep failed',
      );
    } finally {
      running = false;
    }
  };

  void tick();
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
