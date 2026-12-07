export const FAILURE_REASONS = [
  'timed_out',
  'repo_too_large',
  'install_failed',
  'sandbox_error',
  'clone_failed',
  'github_api_error',
  'stale_run_recovered',
  'unknown_error',
] as const;

export type FailureReason = (typeof FAILURE_REASONS)[number];

export interface FailureReasonInfo {
  reason: FailureReason;
  label: string;
  description: string;
  isInfrastructureError: boolean;
}

export const FAILURE_REASON_DESCRIPTIONS: Readonly<Record<FailureReason, FailureReasonInfo>> = {
  timed_out: {
    reason: 'timed_out',
    label: 'Timed Out',
    description: 'Evaluation exceeded the maximum allowed execution time.',
    isInfrastructureError: true,
  },
  repo_too_large: {
    reason: 'repo_too_large',
    label: 'Repository Too Large',
    description: 'The repository exceeds the maximum allowed size limit for automated grading.',
    isInfrastructureError: false,
  },
  install_failed: {
    reason: 'install_failed',
    label: 'Dependency Install Failed',
    description: 'Installing project dependencies failed inside the sandbox.',
    isInfrastructureError: false,
  },
  sandbox_error: {
    reason: 'sandbox_error',
    label: 'Sandbox Error',
    description: 'An infrastructure error occurred while running the grading sandbox.',
    isInfrastructureError: true,
  },
  clone_failed: {
    reason: 'clone_failed',
    label: 'Repository Fetch Failed',
    description: 'Fetching the submission repository from GitHub failed.',
    isInfrastructureError: true,
  },
  github_api_error: {
    reason: 'github_api_error',
    label: 'GitHub API Error',
    description: 'Communicating with the GitHub API failed after retries.',
    isInfrastructureError: true,
  },
  stale_run_recovered: {
    reason: 'stale_run_recovered',
    label: 'Stale Run Recovered',
    description: 'The previous grading run stalled and was recovered for retry.',
    isInfrastructureError: true,
  },
  unknown_error: {
    reason: 'unknown_error',
    label: 'Unexpected Error',
    description: 'An unexpected error prevented automated grading from completing.',
    isInfrastructureError: true,
  },
};

export function isFailureReason(value: unknown): value is FailureReason {
  return typeof value === 'string' && (FAILURE_REASONS as readonly string[]).includes(value);
}

/**
 * Return human-readable metadata for a failure_reason, falling back to `unknown_error`.
 */
export function describeFailureReason(reason: string | null | undefined): FailureReasonInfo {
  if (isFailureReason(reason)) {
    return FAILURE_REASON_DESCRIPTIONS[reason];
  }
  return FAILURE_REASON_DESCRIPTIONS.unknown_error;
}
