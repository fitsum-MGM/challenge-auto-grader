import type { PrismaClient } from '@grader/db';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  runRetentionSweep,
  startRetentionSweepLoop,
  type RetentionLogger,
} from './retention-scheduler.js';

function createSilentLogger(): RetentionLogger {
  return {
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
  };
}

describe('retention scheduler', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('calls purgeExpiredSubmissions with configured retentionDays and logs counts', async () => {
    const infoSpy = vi.fn();
    const purgeMock = vi.fn().mockResolvedValue({
      deletedSubmissions: 3,
      deletedLogs: 2,
      deletedCandidates: 1,
      cutoffDate: new Date('2026-09-08T00:00:00.000Z'),
    });

    const mockDb = {} as PrismaClient;
    const result = await runRetentionSweep({
      db: mockDb,
      logger: { ...createSilentLogger(), info: infoSpy },
      retentionDays: 90,
      purge: purgeMock,
    });

    expect(purgeMock).toHaveBeenCalledWith({
      db: mockDb,
      retentionDays: 90,
      now: undefined,
    });
    expect(result.deletedSubmissions).toBe(3);
    expect(infoSpy).toHaveBeenCalledWith(
      {
        retentionDays: 90,
        deletedSubmissions: 3,
        deletedLogs: 2,
        deletedCandidates: 1,
      },
      'Data retention sweep completed',
    );
  });

  it('runs periodically without overlapping ticks and stops cleanly on shutdown', async () => {
    vi.useFakeTimers();
    let resolveFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      resolveFirst = resolve;
    });

    let callCount = 0;
    const purgeMock = vi.fn().mockImplementation(async () => {
      callCount += 1;
      if (callCount === 1) {
        await firstGate;
      }
      return {
        deletedSubmissions: 0,
        deletedLogs: 0,
        deletedCandidates: 0,
        cutoffDate: new Date(),
      };
    });

    const loop = startRetentionSweepLoop(
      {
        db: {} as PrismaClient,
        logger: createSilentLogger(),
        retentionDays: 30,
        purge: purgeMock,
      },
      1000,
    );

    await vi.advanceTimersByTimeAsync(1000);
    expect(purgeMock).toHaveBeenCalledTimes(1);

    // Second interval fires while first is still running -> must not overlap.
    await vi.advanceTimersByTimeAsync(1000);
    expect(purgeMock).toHaveBeenCalledTimes(1);

    resolveFirst();
    await vi.advanceTimersByTimeAsync(1000);
    expect(purgeMock).toHaveBeenCalledTimes(2);

    loop.stop();
    await vi.advanceTimersByTimeAsync(3000);
    expect(purgeMock).toHaveBeenCalledTimes(2);
  });
});
