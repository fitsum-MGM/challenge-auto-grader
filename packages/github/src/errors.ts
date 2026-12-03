/**
 * Error thrown when GitHub App environment configuration is incomplete or invalid.
 * Never includes secret values in its message.
 */
export class GithubConfigError extends Error {
  readonly invalidVariables: readonly string[];

  constructor(invalidVariables: readonly string[]) {
    super(`Invalid GitHub App configuration: ${invalidVariables.join(', ')}`);
    this.name = 'GithubConfigError';
    this.invalidVariables = [...invalidVariables];
  }
}

export type GitHubAuthErrorCode =
  'invalid_input' | 'http_error' | 'network_error' | 'timeout' | 'invalid_response';

/**
 * Error thrown when GitHub App authentication or installation token exchange fails.
 * Carries only a safe error code and optional HTTP status, never secrets or response bodies.
 */
export class GitHubAuthError extends Error {
  readonly code: GitHubAuthErrorCode;
  readonly status?: number;

  constructor(code: GitHubAuthErrorCode, status?: number) {
    super(
      status !== undefined
        ? `GitHub authentication failed (${code}, status=${status})`
        : `GitHub authentication failed (${code})`,
    );
    this.name = 'GitHubAuthError';
    this.code = code;
    if (status !== undefined) {
      this.status = status;
    }
  }
}

export type GithubApiErrorKind =
  | 'unauthorized'
  | 'permission_denied'
  | 'not_found'
  | 'validation_failed'
  | 'rate_limited'
  | 'server_error'
  | 'network'
  | 'timeout'
  | 'invalid_response';

export interface GithubApiErrorOptions {
  kind: GithubApiErrorKind;
  status?: number;
  retryAfterSeconds?: number;
  retryable: boolean;
}

/**
 * Error thrown when a GitHub REST API write operation fails.
 * Never includes tokens, keys, headers, or request/response bodies.
 */
export class GithubApiError extends Error {
  readonly kind: GithubApiErrorKind;
  readonly status?: number;
  readonly retryAfterSeconds?: number;
  readonly retryable: boolean;

  constructor(options: GithubApiErrorOptions) {
    super(
      options.status !== undefined
        ? `GitHub API error (${options.kind}, status=${options.status})`
        : `GitHub API error (${options.kind})`,
    );
    this.name = 'GithubApiError';
    this.kind = options.kind;
    this.retryable = options.retryable;
    if (options.status !== undefined) {
      this.status = options.status;
    }
    if (options.retryAfterSeconds !== undefined) {
      this.retryAfterSeconds = options.retryAfterSeconds;
    }
  }
}
