import type { Finding, FindingCode, RunnerResult } from '@grader/runners';

export type UnscorableReason =
  'runner_error' | 'runner_timeout' | 'harness_failed' | 'harness_timeout' | 'no_report';

export type RunnerClassification =
  { scorable: true } | { scorable: false; reason: UnscorableReason };

function hasFindingCode(findings: readonly Finding[], code: FindingCode): boolean {
  return findings.some((finding) => finding.code === code);
}

/**
 * Determine whether a runner result represents a scorable candidate run
 * or an infrastructure/harness failure that should not be graded.
 */
export function classifyRunnerResult(result: RunnerResult): RunnerClassification {
  if (result.outcome === 'error') {
    return { scorable: false, reason: 'runner_error' };
  }

  if (result.outcome === 'timed_out') {
    return { scorable: false, reason: 'runner_timeout' };
  }

  if (hasFindingCode(result.findings, 'harness_timeout')) {
    return { scorable: false, reason: 'harness_timeout' };
  }

  if (hasFindingCode(result.findings, 'harness_failed')) {
    return { scorable: false, reason: 'harness_failed' };
  }

  if (result.report !== null || hasFindingCode(result.findings, 'missing_entry')) {
    return { scorable: true };
  }

  return { scorable: false, reason: 'no_report' };
}
