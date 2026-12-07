import { GitHubAuthError, GithubApiError } from '@grader/github';
import { SubmissionFetchError } from '@grader/sandbox';

export const DEFAULT_MAX_GITHUB_RETRIES = 4;
const DEFAULT_BASE_DELAY_MS = 500;
const DEFAULT_MAX_DELAY_MS = 30_000;
const DEFAULT_JITTER_RATIO = 0.25;

const RETRYABLE_HTTP_STATUSES = new Set([408, 429, 500, 502, 503, 504]);
const NON_RETRYABLE_HTTP_STATUSES = new Set([401, 404, 422]);
const RETRYABLE_NETWORK_CODES = new Set([
  'ECONNRESET',
  'ETIMEDOUT',
  'EAI_AGAIN',
  'ECONNREFUSED',
  'ENOTFOUND',
  'EPIPE',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_SOCKET',
]);

export interface GitHubRetryLogger {
  warn(obj: Record<string, unknown>, msg?: string): void;
}

export interface GitHubRetryOptions {
  maxRetries?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  jitterRatio?: number;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  logger?: GitHubRetryLogger;
  operation?: string;
}

interface ErrorMetadata {
  retryable: boolean;
  status?: number;
  retryAfterSeconds?: number;
  errorKind: string;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function extractNetworkCode(err: unknown): string | undefined {
  if (typeof err !== 'object' || err === null) {
    return undefined;
  }
  const rec = err as { code?: unknown; cause?: unknown };
  if (typeof rec.code === 'string') {
    return rec.code;
  }
  if (typeof rec.cause === 'object' && rec.cause !== null) {
    const causeCode = (rec.cause as { code?: unknown }).code;
    if (typeof causeCode === 'string') {
      return causeCode;
    }
  }
  return undefined;
}

export function classifyGitHubError(err: unknown): ErrorMetadata {
  if (err instanceof GithubApiError) {
    const retryable = err.retryable || err.status === 408;
    return {
      retryable,
      status: err.status,
      retryAfterSeconds: err.retryAfterSeconds,
      errorKind: err.kind,
    };
  }

  if (err instanceof GitHubAuthError) {
    if (err.code === 'network_error' || err.code === 'timeout') {
      return { retryable: true, errorKind: err.code };
    }
    if (err.code === 'http_error' && err.status !== undefined) {
      return {
        retryable: RETRYABLE_HTTP_STATUSES.has(err.status),
        status: err.status,
        errorKind: err.code,
      };
    }
    return { retryable: false, status: err.status, errorKind: err.code };
  }

  if (err instanceof SubmissionFetchError) {
    const status = err.statusCode;
    if (status === undefined) {
      return { retryable: true, errorKind: 'fetch_network' };
    }
    return {
      retryable: RETRYABLE_HTTP_STATUSES.has(status),
      status,
      errorKind: 'fetch_http',
    };
  }

  if (typeof err === 'object' && err !== null) {
    const rec = err as {
      status?: unknown;
      statusCode?: unknown;
      retryAfterSeconds?: unknown;
      name?: unknown;
    };
    const status =
      typeof rec.status === 'number'
        ? rec.status
        : typeof rec.statusCode === 'number'
          ? rec.statusCode
          : undefined;
    const retryAfterSeconds =
      typeof rec.retryAfterSeconds === 'number' && Number.isFinite(rec.retryAfterSeconds)
        ? rec.retryAfterSeconds
        : undefined;

    if (status !== undefined) {
      if (NON_RETRYABLE_HTTP_STATUSES.has(status)) {
        return { retryable: false, status, errorKind: 'http_client_error' };
      }
      if (status === 403 && retryAfterSeconds === undefined) {
        return { retryable: false, status, errorKind: 'permission_denied' };
      }
      if (
        RETRYABLE_HTTP_STATUSES.has(status) ||
        (status === 403 && retryAfterSeconds !== undefined)
      ) {
        return {
          retryable: true,
          status,
          retryAfterSeconds,
          errorKind: status === 429 || status === 403 ? 'rate_limited' : 'server_error',
        };
      }
      return { retryable: false, status, errorKind: 'http_error' };
    }

    if (rec.name === 'AbortError' || rec.name === 'TimeoutError') {
      return { retryable: true, errorKind: 'timeout' };
    }
  }

  const netCode = extractNetworkCode(err);
  if (netCode !== undefined && RETRYABLE_NETWORK_CODES.has(netCode)) {
    return { retryable: true, errorKind: netCode };
  }

  return {
    retryable: false,
    errorKind: err instanceof Error ? err.name : 'unknown',
  };
}

export function isRetryableGitHubError(err: unknown): boolean {
  return classifyGitHubError(err).retryable;
}

export function computeGitHubBackoffMs(
  attemptIndex: number,
  meta: ErrorMetadata,
  options?: {
    baseDelayMs?: number;
    maxDelayMs?: number;
    jitterRatio?: number;
    random?: () => number;
  },
): number {
  const baseDelayMs = options?.baseDelayMs ?? DEFAULT_BASE_DELAY_MS;
  const maxDelayMs = options?.maxDelayMs ?? DEFAULT_MAX_DELAY_MS;
  const jitterRatio = options?.jitterRatio ?? DEFAULT_JITTER_RATIO;
  const randomFn = options?.random ?? Math.random;

  let delayMs: number;
  if (meta.retryAfterSeconds !== undefined && meta.retryAfterSeconds > 0) {
    delayMs = Math.min(maxDelayMs, meta.retryAfterSeconds * 1000);
  } else {
    delayMs = Math.min(maxDelayMs, baseDelayMs * 2 ** attemptIndex);
  }

  const jitterMultiplier = 1 + (randomFn() * 2 - 1) * jitterRatio;
  return Math.max(0, Math.round(delayMs * jitterMultiplier));
}

/**
 * Execute a GitHub API operation with exponential backoff, jitter, and Retry-After support.
 * Retries transient 408/429/5xx/network errors up to `maxRetries` times and fails immediately
 * on non-retryable 4xx errors (401, non-rate-limit 403, 404, 422).
 */
export async function withGitHubRetry<T>(
  fn: () => Promise<T>,
  options: GitHubRetryOptions = {},
): Promise<T> {
  const maxRetries = options.maxRetries ?? DEFAULT_MAX_GITHUB_RETRIES;
  const sleepFn = options.sleep ?? defaultSleep;

  for (let attempt = 0; ; attempt += 1) {
    try {
      return await fn();
    } catch (err: unknown) {
      const meta = classifyGitHubError(err);
      if (!meta.retryable || attempt >= maxRetries) {
        throw err;
      }

      const delayMs = computeGitHubBackoffMs(attempt, meta, options);
      options.logger?.warn(
        {
          operation: options.operation ?? 'github_api',
          attempt: attempt + 1,
          maxRetries,
          delayMs,
          ...(meta.status !== undefined ? { status: meta.status } : {}),
          errorKind: meta.errorKind,
        },
        'Retrying transient GitHub API error',
      );

      if (delayMs > 0) {
        await sleepFn(delayMs);
      }
    }
  }
}
