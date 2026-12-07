import { GithubApiError, type InstallationTokenProvider } from '@grader/github';
import { withGitHubRetry, type GitHubRetryLogger } from './github-retry.js';

export const DEFAULT_MAX_REPO_SIZE_KB = 51_200;
const DEFAULT_API_BASE_URL = 'https://api.github.com';
const DEFAULT_METADATA_TIMEOUT_MS = 10_000;
const REPO_SEGMENT_REGEX = /^[A-Za-z0-9_.-]{1,100}$/;

/**
 * Thrown when a repository exceeds the configured MAX_REPO_SIZE_KB limit.
 */
export class RepoTooLargeError extends Error {
  constructor(
    readonly sizeKb: number,
    readonly maxRepoSizeKb: number,
  ) {
    super(`Repository size (${sizeKb} KB) exceeds limit (${maxRepoSizeKb} KB)`);
    this.name = 'RepoTooLargeError';
  }
}

export interface CheckRepositorySizeOptions {
  owner: string;
  repoName: string;
  installationId: number;
  tokenProvider: Pick<InstallationTokenProvider, 'getInstallationToken'>;
  maxRepoSizeKb?: number;
  maxRetries?: number;
  fetch?: typeof globalThis.fetch;
  apiBaseUrl?: string;
  timeoutMs?: number;
  logger?: GitHubRetryLogger;
}

export interface CheckRepositorySizeResult {
  sizeKb: number;
}

function validateRepoSegments(owner: string, repoName: string): void {
  if (
    !REPO_SEGMENT_REGEX.test(owner) ||
    !REPO_SEGMENT_REGEX.test(repoName) ||
    owner === '.' ||
    owner === '..' ||
    repoName === '.' ||
    repoName === '..'
  ) {
    throw new GithubApiError({ kind: 'validation_failed', retryable: false });
  }
}

/**
 * Build safe shallow git clone arguments (`--depth=1`) for bounded repository fetches.
 */
export function buildSafeGitCloneArgs(url: string, destDir: string): string[] {
  return ['clone', '--depth=1', '--single-branch', url, destDir];
}

/**
 * Query GitHub repository metadata before cloning/downloading and reject repositories
 * exceeding `maxRepoSizeKb` with `RepoTooLargeError`.
 */
export async function checkRepositorySize(
  options: CheckRepositorySizeOptions,
): Promise<CheckRepositorySizeResult> {
  validateRepoSegments(options.owner, options.repoName);

  const maxRepoSizeKb = options.maxRepoSizeKb ?? DEFAULT_MAX_REPO_SIZE_KB;
  const maxRetries = options.maxRetries ?? 4;
  const fetchFn = options.fetch ?? globalThis.fetch;
  const apiBaseUrl = (options.apiBaseUrl ?? DEFAULT_API_BASE_URL).replace(/\/+$/, '');
  const timeoutMs = options.timeoutMs ?? DEFAULT_METADATA_TIMEOUT_MS;

  const { token } = await withGitHubRetry(
    () =>
      options.tokenProvider.getInstallationToken(options.installationId, {
        repositories: [options.repoName],
        permissions: { contents: 'read' },
      }),
    { maxRetries, logger: options.logger, operation: 'getInstallationToken' },
  );

  const sizeKb = await withGitHubRetry(
    async () => {
      const response = await fetchFn(`${apiBaseUrl}/repos/${options.owner}/${options.repoName}`, {
        method: 'GET',
        headers: {
          Accept: 'application/vnd.github+json',
          Authorization: `Bearer ${token}`,
          'User-Agent': 'challenge-auto-grader',
          'X-GitHub-Api-Version': '2022-11-28',
        },
        signal: AbortSignal.timeout(timeoutMs),
      });

      if (!response.ok) {
        const retryAfterHeader = response.headers.get('retry-after');
        const retryAfterSeconds =
          retryAfterHeader !== null && /^\d+$/.test(retryAfterHeader.trim())
            ? Number(retryAfterHeader.trim())
            : undefined;
        const retryable =
          response.status === 408 ||
          response.status === 429 ||
          (response.status === 403 && retryAfterSeconds !== undefined) ||
          response.status >= 500;
        throw new GithubApiError({
          kind:
            response.status === 404
              ? 'not_found'
              : response.status === 429
                ? 'rate_limited'
                : 'server_error',
          status: response.status,
          retryAfterSeconds,
          retryable,
        });
      }

      const data: unknown = await response.json();
      if (
        typeof data !== 'object' ||
        data === null ||
        Array.isArray(data) ||
        typeof (data as { size?: unknown }).size !== 'number' ||
        !Number.isFinite((data as { size: number }).size)
      ) {
        throw new GithubApiError({ kind: 'invalid_response', retryable: false });
      }

      return (data as { size: number }).size;
    },
    { maxRetries, logger: options.logger, operation: 'getRepositoryMetadata' },
  );

  if (sizeKb > maxRepoSizeKb) {
    throw new RepoTooLargeError(sizeKb, maxRepoSizeKb);
  }

  return { sizeKb };
}
