import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_STALE_RUN_THRESHOLD_MS,
  startStaleRunDetector,
  sweepStaleRuns,
  type StaleRunLogger,
  type StaleRunQueue,
} from './stale-run-detector.js';

function makeLogger(): {
  logger: StaleRunLogger;
  warnCalls: Array<{ obj: Record<string, unknown>; msg?: string }>;
} {
  const warnCalls: Array<{ obj: Record<string, unknown>; msg?: string }> = [];
  return {
    warnCalls,
    logger: {
      info: () => undefined,
      warn: (obj, msg) => {
        warnCalls.push({ obj, msg });
      },
      error: () => undefined,
    },
  };
}

function makeMockDb(options: {
  staleRuns: Array<{
    id: string;
    submissionId: string;
    attempt: number;
    challengeRepo: string;
  }>;
  hasNewerActiveRun?: boolean;
}) {
  const updatedRuns: Array<{ where: unknown; data: unknown }> = [];
  const createdRuns: Array<{ data: unknown }> = [];
  const updatedSubmissions: Array<{ where: unknown; data: unknown }> = [];

  const tx = {
    gradingRun: {
      updateMany: vi.fn((args: { where: unknown; data: unknown }) => {
        updatedRuns.push(args);
        return Promise.resolve({ count: 1 });
      }),
      findFirst: vi.fn(() =>
        Promise.resolve(options.hasNewerActiveRun ? { id: 'newer-run-id' } : null),
      ),
      create: vi.fn((args: { data: unknown }) => {
        createdRuns.push(args);
        return Promise.resolve({ id: 'recovery-run-id' });
      }),
    },
    submission: {
      updateMany: vi.fn((args: { where: unknown; data: unknown }) => {
        updatedSubmissions.push(args);
        return Promise.resolve({ count: 1 });
      }),
    },
  };

  const db = {
    gradingRun: {
      findMany: vi.fn(() =>
        Promise.resolve(
          options.staleRuns.map((r) => ({
            id: r.id,
            submissionId: r.submissionId,
            attempt: r.attempt,
            submission: {
              challenge: {
                repo: r.challengeRepo,
              },
            },
          })),
        ),
      ),
    },
    $transaction: vi.fn((fn: (t: typeof tx) => Promise<unknown>) => fn(tx)),
  };

  return {
    db: db as unknown as Parameters<typeof sweepStaleRuns>[0]['db'],
    updatedRuns,
    createdRuns,
    updatedSubmissions,
  };
}

describe('sweepStaleRuns', () => {
  it('marks expired running run failed, enqueues recovery attempt, and logs structured fields', async () => {
    const now = new Date('2026-12-07T10:00:00.000Z');
    const { db, updatedRuns, createdRuns, updatedSubmissions } = makeMockDb({
      staleRuns: [
        {
          id: 'run-stale-1',
          submissionId: 'sub-1',
          attempt: 1,
          challengeRepo: 'example-org/go-tasks-api',
        },
      ],
    });
    const enqueue = vi.fn(() => Promise.resolve());
    const queue: StaleRunQueue = { enqueue };
    const { logger, warnCalls } = makeLogger();

    const result = await sweepStaleRuns({
      db,
      queue,
      logger,
      thresholdMs: DEFAULT_STALE_RUN_THRESHOLD_MS,
      maxAttempts: 3,
      now: () => now,
    });

    expect(result).toEqual({ recovered: 1, failed: 0 });
    expect(updatedRuns[0]?.data).toEqual({
      status: 'failed',
      finishedAt: now,
      failureReason: 'stale_run_recovered',
    });
    expect(createdRuns[0]?.data).toEqual({
      submissionId: 'sub-1',
      status: 'queued',
      attempt: 2,
    });
    expect(updatedSubmissions[0]?.data).toEqual({ status: 'queued' });
    expect(enqueue).toHaveBeenCalledWith('sub-1');
    expect(warnCalls[0]?.obj).toMatchObject({
      submission_id: 'sub-1',
      run_id: 'run-stale-1',
      challenge: 'example-org/go-tasks-api',
      outcome: 'recovered',
    });
  });

  it('marks submission failed when maxAttempts is exhausted without enqueueing', async () => {
    const now = new Date('2026-12-07T10:00:00.000Z');
    const { db, createdRuns, updatedSubmissions } = makeMockDb({
      staleRuns: [
        {
          id: 'run-stale-3',
          submissionId: 'sub-3',
          attempt: 3,
          challengeRepo: 'example-org/go-tasks-api',
        },
      ],
    });
    const enqueue = vi.fn(() => Promise.resolve());
    const queue: StaleRunQueue = { enqueue };
    const { logger } = makeLogger();

    const result = await sweepStaleRuns({
      db,
      queue,
      logger,
      maxAttempts: 3,
      now: () => now,
    });

    expect(result).toEqual({ recovered: 0, failed: 1 });
    expect(createdRuns).toHaveLength(0);
    expect(updatedSubmissions[0]?.data).toEqual({ status: 'failed' });
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('skips creating a recovery run if a newer active run already exists', async () => {
    const { db, createdRuns, updatedSubmissions } = makeMockDb({
      staleRuns: [
        {
          id: 'run-stale-1',
          submissionId: 'sub-2',
          attempt: 1,
          challengeRepo: 'example-org/go-tasks-api',
        },
      ],
      hasNewerActiveRun: true,
    });
    const enqueue = vi.fn(() => Promise.resolve());
    const queue: StaleRunQueue = { enqueue };
    const { logger } = makeLogger();

    const result = await sweepStaleRuns({ db, queue, logger });

    expect(result).toEqual({ recovered: 0, failed: 0 });
    expect(createdRuns).toHaveLength(0);
    expect(updatedSubmissions).toHaveLength(0);
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('starts and stops the background detector interval cleanly', () => {
    const { db } = makeMockDb({ staleRuns: [] });
    const queue: StaleRunQueue = { enqueue: vi.fn(() => Promise.resolve()) };
    const { logger } = makeLogger();

    const loop = startStaleRunDetector({ db, queue, logger }, 60_000);
    expect(() => loop.stop()).not.toThrow();
  });
});
