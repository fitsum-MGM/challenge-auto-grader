import type { RunnerResult } from '@grader/runners';

export interface FlakyRetrySummary {
  flakyDetected: boolean;
  initialPassed: number;
  initialTotal: number;
  retryPassed: number;
  retryTotal: number;
}

export interface FlakyRetryRunOutcome<T> {
  initial: T;
  retry?: T;
  selected: T;
  flakyDetected: boolean;
}

function countReportTests(result: RunnerResult): { passed: number; total: number } {
  if (!result.report) {
    return { passed: 0, total: 0 };
  }
  const total = result.report.tests.length;
  let passed = 0;
  for (const t of result.report.tests) {
    if (t.status === 'passed') {
      passed += 1;
    }
  }
  return { passed, total };
}

/**
 * Summarize a 2-attempt runner execution, flagging `flakyDetected: true` when
 * the retry attempt passed more tests than the initial attempt.
 */
export function summarizeFlakyAttempts(
  attempts: readonly RunnerResult[],
): FlakyRetrySummary | undefined {
  if (attempts.length < 2) {
    return undefined;
  }

  const initial = countReportTests(attempts[0]);
  const retry = countReportTests(attempts[1]);

  return {
    flakyDetected: retry.passed > initial.passed,
    initialPassed: initial.passed,
    initialTotal: initial.total,
    retryPassed: retry.passed,
    retryTotal: retry.total,
  };
}

/**
 * Execute a test run function and, if it completes without timeout and
 * `testsPassed < testsTotal`, automatically re-run it one additional time.
 */
export async function executeWithFlakyRetry<
  T extends { testsPassed: number; testsTotal: number; timedOut?: boolean },
>(runOnce: () => Promise<T>): Promise<FlakyRetryRunOutcome<T>> {
  const initial = await runOnce();
  if (initial.timedOut || initial.testsPassed >= initial.testsTotal) {
    return {
      initial,
      selected: initial,
      flakyDetected: false,
    };
  }

  const retry = await runOnce();
  const flakyDetected = retry.testsPassed > initial.testsPassed;
  const selected = retry.testsPassed >= initial.testsPassed ? retry : initial;

  return {
    initial,
    retry,
    selected,
    flakyDetected,
  };
}
