import { GitHubAuthError, GithubApiError } from '@grader/github';
import { describe, expect, it, vi } from 'vitest';
import { withGitHubRetry, type GitHubRetryLogger } from './github-retry.js';

function makeLogger(): {
  logger: GitHubRetryLogger;
  warnCalls: Array<{ obj: Record<string, unknown>; msg?: string }>;
} {
  const warnCalls: Array<{ obj: Record<string, unknown>; msg?: string }> = [];
  return {
    warnCalls,
    logger: {
      warn: (obj, msg) => {
        warnCalls.push({ obj, msg });
      },
    },
  };
}

describe('withGitHubRetry', () => {
  it('retries 429 with Retry-After and 503 transient errors until succeeding', async () => {
    const delays: number[] = [];
    const { logger, warnCalls } = makeLogger();
    let attempt = 0;

    const result = await withGitHubRetry(
      () => {
        attempt += 1;
        if (attempt === 1) {
          return Promise.reject(
            new GithubApiError({
              kind: 'rate_limited',
              status: 429,
              retryAfterSeconds: 3,
              retryable: true,
            }),
          );
        }
        if (attempt === 2) {
          return Promise.reject(
            new GithubApiError({
              kind: 'server_error',
              status: 503,
              retryable: true,
            }),
          );
        }
        return Promise.resolve('ok');
      },
      {
        maxRetries: 4,
        baseDelayMs: 100,
        jitterRatio: 0,
        random: () => 0.5,
        sleep: (ms) => {
          delays.push(ms);
          return Promise.resolve();
        },
        logger,
        operation: 'createIssueComment',
      },
    );

    expect(result).toBe('ok');
    expect(attempt).toBe(3);
    expect(delays).toEqual([3000, 200]);
    expect(warnCalls).toHaveLength(2);
    expect(warnCalls[0]?.obj).toMatchObject({
      operation: 'createIssueComment',
      attempt: 1,
      status: 429,
      errorKind: 'rate_limited',
    });
    expect(warnCalls[1]?.obj).toMatchObject({
      operation: 'createIssueComment',
      attempt: 2,
      status: 503,
      errorKind: 'server_error',
    });
  });

  it('retries transient network errors and stops after maxRetries', async () => {
    const sleep = vi.fn(() => Promise.resolve());
    let calls = 0;

    await expect(
      withGitHubRetry(
        () => {
          calls += 1;
          return Promise.reject(Object.assign(new Error('socket reset'), { code: 'ECONNRESET' }));
        },
        {
          maxRetries: 2,
          baseDelayMs: 50,
          jitterRatio: 0,
          sleep,
        },
      ),
    ).rejects.toThrow('socket reset');

    expect(calls).toBe(3);
    expect(sleep).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['404 not_found', new GithubApiError({ kind: 'not_found', status: 404, retryable: false })],
    [
      '422 validation_failed',
      new GithubApiError({ kind: 'validation_failed', status: 422, retryable: false }),
    ],
    [
      '401 unauthorized',
      new GithubApiError({ kind: 'unauthorized', status: 401, retryable: false }),
    ],
    [
      '403 permission_denied',
      new GithubApiError({ kind: 'permission_denied', status: 403, retryable: false }),
    ],
    ['auth invalid_input', new GitHubAuthError('invalid_input')],
  ])('fails immediately without retrying on %s', async (_label, err) => {
    const sleep = vi.fn(() => Promise.resolve());
    let calls = 0;

    await expect(
      withGitHubRetry(
        () => {
          calls += 1;
          return Promise.reject(err);
        },
        { maxRetries: 4, sleep },
      ),
    ).rejects.toBe(err);

    expect(calls).toBe(1);
    expect(sleep).not.toHaveBeenCalled();
  });
});
