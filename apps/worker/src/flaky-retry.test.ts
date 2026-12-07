import type { RunnerResult } from '@grader/runners';
import { describe, expect, it, vi } from 'vitest';
import { executeWithFlakyRetry, summarizeFlakyAttempts } from './flaky-retry.js';

function makeRunnerResult(passedCount: number, totalCount: number): RunnerResult {
  const tests = Array.from({ length: totalCount }, (_, i) => ({
    id: `test-${i + 1}`,
    requirement: 'GO-TEST',
    level: 'required' as const,
    status: i < passedCount ? ('passed' as const) : ('failed' as const),
    durationMs: 10,
  }));

  return {
    outcome: 'completed',
    report: {
      schemaVersion: 1,
      harness: { id: 'go-api', version: '1.0.0' },
      port: null,
      serverReady: true,
      readyMs: null,
      tests,
    },
    findings: [],
  };
}

describe('executeWithFlakyRetry & summarizeFlakyAttempts', () => {
  it('does not retry when all tests pass on the first run', async () => {
    const runOnce = vi.fn(() => Promise.resolve({ testsPassed: 4, testsTotal: 4 }));
    const outcome = await executeWithFlakyRetry(runOnce);

    expect(runOnce).toHaveBeenCalledTimes(1);
    expect(outcome.flakyDetected).toBe(false);
    expect(outcome.retry).toBeUndefined();
    expect(outcome.selected).toEqual({ testsPassed: 4, testsTotal: 4 });
  });

  it('does not retry when the initial run timed out', async () => {
    const runOnce = vi.fn(() => Promise.resolve({ testsPassed: 0, testsTotal: 4, timedOut: true }));
    const outcome = await executeWithFlakyRetry(runOnce);

    expect(runOnce).toHaveBeenCalledTimes(1);
    expect(outcome.flakyDetected).toBe(false);
    expect(outcome.retry).toBeUndefined();
  });

  it('retries once on failure and flags flakyDetected when the second run passes more tests', async () => {
    let call = 0;
    const runOnce = vi.fn(() => {
      call += 1;
      if (call === 1) {
        return Promise.resolve({ testsPassed: 2, testsTotal: 4 });
      }
      return Promise.resolve({ testsPassed: 4, testsTotal: 4 });
    });

    const outcome = await executeWithFlakyRetry(runOnce);

    expect(runOnce).toHaveBeenCalledTimes(2);
    expect(outcome.flakyDetected).toBe(true);
    expect(outcome.initial).toEqual({ testsPassed: 2, testsTotal: 4 });
    expect(outcome.retry).toEqual({ testsPassed: 4, testsTotal: 4 });
    expect(outcome.selected).toEqual({ testsPassed: 4, testsTotal: 4 });
  });

  it('retries once when tests fail deterministically and keeps flakyDetected false', async () => {
    const runOnce = vi.fn(() => Promise.resolve({ testsPassed: 2, testsTotal: 4 }));

    const outcome = await executeWithFlakyRetry(runOnce);

    expect(runOnce).toHaveBeenCalledTimes(2);
    expect(outcome.flakyDetected).toBe(false);
    expect(outcome.selected).toEqual({ testsPassed: 2, testsTotal: 4 });
  });

  it('summarizes 2-attempt RunnerResults for persistence and PR feedback', () => {
    expect(summarizeFlakyAttempts([makeRunnerResult(4, 4)])).toBeUndefined();

    const summary = summarizeFlakyAttempts([makeRunnerResult(1, 4), makeRunnerResult(4, 4)]);
    expect(summary).toEqual({
      flakyDetected: true,
      initialPassed: 1,
      initialTotal: 4,
      retryPassed: 4,
      retryTotal: 4,
    });
  });
});
