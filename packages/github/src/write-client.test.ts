import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { GithubApiError, type GithubLogger } from './index.js';
import { createGithubWriteClient, type CommitStatusState } from './write-client.js';

describe('createGithubWriteClient', () => {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const privateKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const privateKeyCanary =
    privateKeyPem.split('\n').find((line) => line.length > 20 && !line.startsWith('---')) ??
    privateKeyPem;

  const validSha = '0123456789abcdef0123456789abcdef01234567';
  const nowSeconds = 1_700_000_000;
  const expiresAtIso = new Date((nowSeconds + 3600) * 1000).toISOString();

  function createCapturingLogger(): {
    logger: GithubLogger;
    entries: Array<{ level: string; obj: Record<string, unknown>; msg?: string }>;
  } {
    const entries: Array<{ level: string; obj: Record<string, unknown>; msg?: string }> = [];
    return {
      entries,
      logger: {
        info: (obj, msg) => entries.push({ level: 'info', obj, msg }),
        warn: (obj, msg) => entries.push({ level: 'warn', obj, msg }),
        error: (obj, msg) => entries.push({ level: 'error', obj, msg }),
      },
    };
  }

  function jsonResponse(body: unknown, status = 200, headers?: Record<string, string>): Response {
    return new Response(JSON.stringify(body), {
      status,
      headers: { 'Content-Type': 'application/json', ...headers },
    });
  }

  function getUrl(input: RequestInfo | URL): string {
    return typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
  }

  async function expectApiError(
    promise: Promise<unknown>,
    expected: {
      kind: GithubApiError['kind'];
      retryable: boolean;
      status?: number;
      retryAfterSeconds?: number;
    },
  ): Promise<GithubApiError> {
    let caught: unknown;
    try {
      await promise;
    } catch (err: unknown) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(GithubApiError);
    const apiError = caught as GithubApiError;
    expect(apiError.kind).toBe(expected.kind);
    expect(apiError.retryable).toBe(expected.retryable);
    if (expected.status !== undefined) {
      expect(apiError.status).toBe(expected.status);
    }
    if (expected.retryAfterSeconds !== undefined) {
      expect(apiError.retryAfterSeconds).toBe(expected.retryAfterSeconds);
    }
    return apiError;
  }

  describe('createCommitStatus', () => {
    it('sends POST with required headers, redirect manual, body, and repo-scoped statuses:write token', async () => {
      const tokenCanary = 'ghs_canary_status_token_xyz';
      const calls: Array<{ url: string; init: RequestInit | undefined }> = [];

      const mockFetch = vi.fn<typeof globalThis.fetch>((input, init) => {
        const url = getUrl(input);
        calls.push({ url, init });
        if (url.endsWith('/installation')) {
          return Promise.resolve(jsonResponse({ id: 777 }, 200));
        }
        if (url.endsWith('/access_tokens')) {
          return Promise.resolve(
            jsonResponse({ token: tokenCanary, expires_at: expiresAtIso }, 201),
          );
        }
        return Promise.resolve(jsonResponse({ id: 1, state: 'success' }, 201));
      });

      const client = createGithubWriteClient({
        appId: 123,
        privateKey,
        fetch: mockFetch,
        now: () => nowSeconds,
      });

      await client.createCommitStatus({
        owner: 'acme-org',
        repo: 'challenge-repo',
        sha: validSha,
        state: 'success',
        description: 'All tests passed',
        context: 'ci/grader',
      });

      expect(mockFetch).toHaveBeenCalledTimes(3);

      const tokenCall = calls[1];
      expect(tokenCall?.url).toBe('https://api.github.com/app/installations/777/access_tokens');
      expect(JSON.parse(tokenCall?.init?.body as string)).toEqual({
        repositories: ['challenge-repo'],
        permissions: { statuses: 'write' },
      });

      const statusCall = calls[2];
      expect(statusCall?.url).toBe(
        `https://api.github.com/repos/acme-org/challenge-repo/statuses/${validSha}`,
      );
      expect(statusCall?.init?.method).toBe('POST');
      expect(statusCall?.init?.redirect).toBe('manual');
      expect(statusCall?.init?.signal).toBeInstanceOf(AbortSignal);

      const headers = statusCall?.init?.headers as Record<string, string>;
      expect(headers['Authorization']).toBe(`Bearer ${tokenCanary}`);
      expect(headers['Accept']).toBe('application/vnd.github+json');
      expect(headers['X-GitHub-Api-Version']).toBe('2022-11-28');
      expect(headers['User-Agent']).toBeTruthy();
      expect(headers['Content-Type']).toBe('application/json');

      expect(JSON.parse(statusCall?.init?.body as string)).toEqual({
        state: 'success',
        description: 'All tests passed',
        context: 'ci/grader',
      });
    });

    it('sends status context and description verbatim without trimming or markup', async () => {
      let capturedBody = '';
      const mockFetch = vi.fn<typeof globalThis.fetch>((input, init) => {
        const url = getUrl(input);
        if (url.endsWith('/installation')) {
          return Promise.resolve(jsonResponse({ id: 777 }, 200));
        }
        if (url.endsWith('/access_tokens')) {
          return Promise.resolve(jsonResponse({ token: 'ghs_tok', expires_at: expiresAtIso }, 201));
        }
        capturedBody = init?.body as string;
        return Promise.resolve(jsonResponse({}, 201));
      });

      const client = createGithubWriteClient({
        appId: 123,
        privateKey,
        fetch: mockFetch,
        now: () => nowSeconds,
      });

      const description = '  leading and trailing spaces *raw*  ';
      const context = 'grader/node_crud-v1';

      await client.createCommitStatus({
        owner: 'acme',
        repo: 'repo',
        sha: validSha,
        state: 'failure',
        description,
        context,
      });

      expect(JSON.parse(capturedBody)).toEqual({
        state: 'failure',
        description,
        context,
      });
    });
  });

  describe('createIssueComment and updateIssueComment', () => {
    it('createIssueComment sends POST with pull_requests:write token and returns validated id', async () => {
      const tokenCanary = 'ghs_canary_comment_create';
      const calls: Array<{ url: string; init: RequestInit | undefined }> = [];

      const mockFetch = vi.fn<typeof globalThis.fetch>((input, init) => {
        const url = getUrl(input);
        calls.push({ url, init });
        if (url.endsWith('/installation')) {
          return Promise.resolve(jsonResponse({ id: 888 }, 200));
        }
        if (url.endsWith('/access_tokens')) {
          return Promise.resolve(
            jsonResponse({ token: tokenCanary, expires_at: expiresAtIso }, 201),
          );
        }
        return Promise.resolve(jsonResponse({ id: 424242, body: 'ignored' }, 201));
      });

      const client = createGithubWriteClient({
        appId: 123,
        privateKey,
        fetch: mockFetch,
        now: () => nowSeconds,
      });

      const result = await client.createIssueComment({
        owner: 'acme',
        repo: 'repo-1',
        issueNumber: 15,
        body: 'Score: 100/100',
      });

      expect(result).toEqual({ id: 424242 });
      expect(mockFetch).toHaveBeenCalledTimes(3);

      expect(JSON.parse(calls[1]?.init?.body as string)).toEqual({
        repositories: ['repo-1'],
        permissions: { pull_requests: 'write' },
      });

      const commentCall = calls[2];
      expect(commentCall?.url).toBe('https://api.github.com/repos/acme/repo-1/issues/15/comments');
      expect(commentCall?.init?.method).toBe('POST');
      expect(commentCall?.init?.redirect).toBe('manual');
      expect(JSON.parse(commentCall?.init?.body as string)).toEqual({ body: 'Score: 100/100' });
    });

    it('updateIssueComment sends PATCH with pull_requests:write token and returns validated id', async () => {
      const tokenCanary = 'ghs_canary_comment_update';
      const calls: Array<{ url: string; init: RequestInit | undefined }> = [];

      const mockFetch = vi.fn<typeof globalThis.fetch>((input, init) => {
        const url = getUrl(input);
        calls.push({ url, init });
        if (url.endsWith('/installation')) {
          return Promise.resolve(jsonResponse({ id: 888 }, 200));
        }
        if (url.endsWith('/access_tokens')) {
          return Promise.resolve(
            jsonResponse({ token: tokenCanary, expires_at: expiresAtIso }, 201),
          );
        }
        return Promise.resolve(jsonResponse({ id: 98765 }, 200));
      });

      const client = createGithubWriteClient({
        appId: 123,
        privateKey,
        fetch: mockFetch,
        now: () => nowSeconds,
      });

      const result = await client.updateIssueComment({
        owner: 'acme',
        repo: 'repo-1',
        commentId: 98765,
        body: 'Updated score: 90/100',
      });

      expect(result).toEqual({ id: 98765 });
      expect(mockFetch).toHaveBeenCalledTimes(3);

      expect(JSON.parse(calls[1]?.init?.body as string)).toEqual({
        repositories: ['repo-1'],
        permissions: { pull_requests: 'write' },
      });

      const patchCall = calls[2];
      expect(patchCall?.url).toBe('https://api.github.com/repos/acme/repo-1/issues/comments/98765');
      expect(patchCall?.init?.method).toBe('PATCH');
      expect(patchCall?.init?.redirect).toBe('manual');
      expect(JSON.parse(patchCall?.init?.body as string)).toEqual({
        body: 'Updated score: 90/100',
      });
    });
  });

  describe('input validation before any network call', () => {
    function makeClient() {
      const mockFetch = vi.fn<typeof globalThis.fetch>(() => {
        throw new Error('fetch should not have been called');
      });
      const client = createGithubWriteClient({
        appId: 123,
        privateKey,
        fetch: mockFetch,
        now: () => nowSeconds,
      });
      return { client, mockFetch };
    }

    it('rejects sha of 39 characters without calling fetch', async () => {
      const { client, mockFetch } = makeClient();
      await expectApiError(
        client.createCommitStatus({
          owner: 'acme',
          repo: 'repo',
          sha: 'a'.repeat(39),
          state: 'success',
          description: 'ok',
          context: 'ci/test',
        }),
        { kind: 'validation_failed', retryable: false },
      );
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('rejects sha of 41 characters without calling fetch', async () => {
      const { client, mockFetch } = makeClient();
      await expectApiError(
        client.createCommitStatus({
          owner: 'acme',
          repo: 'repo',
          sha: 'a'.repeat(41),
          state: 'success',
          description: 'ok',
          context: 'ci/test',
        }),
        { kind: 'validation_failed', retryable: false },
      );
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('rejects sha with uppercase characters without calling fetch', async () => {
      const { client, mockFetch } = makeClient();
      await expectApiError(
        client.createCommitStatus({
          owner: 'acme',
          repo: 'repo',
          sha: 'A' + '0'.repeat(39),
          state: 'success',
          description: 'ok',
          context: 'ci/test',
        }),
        { kind: 'validation_failed', retryable: false },
      );
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('rejects owner containing a slash without calling fetch', async () => {
      const { client, mockFetch } = makeClient();
      await expectApiError(
        client.createIssueComment({ owner: 'a/b', repo: 'repo', issueNumber: 1, body: 'hi' }),
        { kind: 'validation_failed', retryable: false },
      );
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('rejects empty owner without calling fetch', async () => {
      const { client, mockFetch } = makeClient();
      await expectApiError(
        client.createIssueComment({ owner: '', repo: 'repo', issueNumber: 1, body: 'hi' }),
        { kind: 'validation_failed', retryable: false },
      );
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('rejects owner of 40 characters without calling fetch', async () => {
      const { client, mockFetch } = makeClient();
      await expectApiError(
        client.createIssueComment({
          owner: 'a'.repeat(40),
          repo: 'repo',
          issueNumber: 1,
          body: 'hi',
        }),
        { kind: 'validation_failed', retryable: false },
      );
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('rejects repo ".." without calling fetch', async () => {
      const { client, mockFetch } = makeClient();
      await expectApiError(
        client.createIssueComment({ owner: 'acme', repo: '..', issueNumber: 1, body: 'hi' }),
        { kind: 'validation_failed', retryable: false },
      );
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('rejects repo with a space without calling fetch', async () => {
      const { client, mockFetch } = makeClient();
      await expectApiError(
        client.createIssueComment({ owner: 'acme', repo: 'a b', issueNumber: 1, body: 'hi' }),
        { kind: 'validation_failed', retryable: false },
      );
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('rejects repo of 101 characters without calling fetch', async () => {
      const { client, mockFetch } = makeClient();
      await expectApiError(
        client.createIssueComment({
          owner: 'acme',
          repo: 'r'.repeat(101),
          issueNumber: 1,
          body: 'hi',
        }),
        { kind: 'validation_failed', retryable: false },
      );
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('rejects issueNumber 0 without calling fetch', async () => {
      const { client, mockFetch } = makeClient();
      await expectApiError(
        client.createIssueComment({ owner: 'acme', repo: 'repo', issueNumber: 0, body: 'hi' }),
        { kind: 'validation_failed', retryable: false },
      );
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('rejects negative issueNumber without calling fetch', async () => {
      const { client, mockFetch } = makeClient();
      await expectApiError(
        client.createIssueComment({ owner: 'acme', repo: 'repo', issueNumber: -1, body: 'hi' }),
        { kind: 'validation_failed', retryable: false },
      );
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('rejects fractional issueNumber without calling fetch', async () => {
      const { client, mockFetch } = makeClient();
      await expectApiError(
        client.createIssueComment({ owner: 'acme', repo: 'repo', issueNumber: 1.5, body: 'hi' }),
        { kind: 'validation_failed', retryable: false },
      );
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('rejects non-number issueNumber without calling fetch', async () => {
      const { client, mockFetch } = makeClient();
      await expectApiError(
        client.createIssueComment({
          owner: 'acme',
          repo: 'repo',
          issueNumber: '7' as unknown as number,
          body: 'hi',
        }),
        { kind: 'validation_failed', retryable: false },
      );
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('rejects unsafe integer issueNumber 2**53 without calling fetch', async () => {
      const { client, mockFetch } = makeClient();
      await expectApiError(
        client.createIssueComment({
          owner: 'acme',
          repo: 'repo',
          issueNumber: 2 ** 53,
          body: 'hi',
        }),
        { kind: 'validation_failed', retryable: false },
      );
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('rejects commentId 0 without calling fetch', async () => {
      const { client, mockFetch } = makeClient();
      await expectApiError(
        client.updateIssueComment({ owner: 'acme', repo: 'repo', commentId: 0, body: 'hi' }),
        { kind: 'validation_failed', retryable: false },
      );
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('rejects negative commentId without calling fetch', async () => {
      const { client, mockFetch } = makeClient();
      await expectApiError(
        client.updateIssueComment({ owner: 'acme', repo: 'repo', commentId: -1, body: 'hi' }),
        { kind: 'validation_failed', retryable: false },
      );
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('rejects fractional commentId without calling fetch', async () => {
      const { client, mockFetch } = makeClient();
      await expectApiError(
        client.updateIssueComment({ owner: 'acme', repo: 'repo', commentId: 1.5, body: 'hi' }),
        { kind: 'validation_failed', retryable: false },
      );
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('rejects non-number commentId without calling fetch', async () => {
      const { client, mockFetch } = makeClient();
      await expectApiError(
        client.updateIssueComment({
          owner: 'acme',
          repo: 'repo',
          commentId: '7' as unknown as number,
          body: 'hi',
        }),
        { kind: 'validation_failed', retryable: false },
      );
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('rejects unsafe integer commentId 2**53 without calling fetch', async () => {
      const { client, mockFetch } = makeClient();
      await expectApiError(
        client.updateIssueComment({
          owner: 'acme',
          repo: 'repo',
          commentId: 2 ** 53,
          body: 'hi',
        }),
        { kind: 'validation_failed', retryable: false },
      );
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('rejects invalid state "failed" without calling fetch', async () => {
      const { client, mockFetch } = makeClient();
      await expectApiError(
        client.createCommitStatus({
          owner: 'acme',
          repo: 'repo',
          sha: validSha,
          state: 'failed' as unknown as CommitStatusState,
          description: 'ok',
          context: 'ci/test',
        }),
        { kind: 'validation_failed', retryable: false },
      );
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('rejects description with a newline without calling fetch', async () => {
      const { client, mockFetch } = makeClient();
      await expectApiError(
        client.createCommitStatus({
          owner: 'acme',
          repo: 'repo',
          sha: validSha,
          state: 'success',
          description: 'line1\nline2',
          context: 'ci/test',
        }),
        { kind: 'validation_failed', retryable: false },
      );
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('rejects description of 141 characters without calling fetch', async () => {
      const { client, mockFetch } = makeClient();
      await expectApiError(
        client.createCommitStatus({
          owner: 'acme',
          repo: 'repo',
          sha: validSha,
          state: 'success',
          description: 'd'.repeat(141),
          context: 'ci/test',
        }),
        { kind: 'validation_failed', retryable: false },
      );
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('rejects context with a space without calling fetch', async () => {
      const { client, mockFetch } = makeClient();
      await expectApiError(
        client.createCommitStatus({
          owner: 'acme',
          repo: 'repo',
          sha: validSha,
          state: 'success',
          description: 'ok',
          context: 'ci test',
        }),
        { kind: 'validation_failed', retryable: false },
      );
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('rejects context of 65 characters without calling fetch', async () => {
      const { client, mockFetch } = makeClient();
      await expectApiError(
        client.createCommitStatus({
          owner: 'acme',
          repo: 'repo',
          sha: validSha,
          state: 'success',
          description: 'ok',
          context: 'c'.repeat(65),
        }),
        { kind: 'validation_failed', retryable: false },
      );
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('rejects empty comment body without calling fetch', async () => {
      const { client, mockFetch } = makeClient();
      await expectApiError(
        client.createIssueComment({ owner: 'acme', repo: 'repo', issueNumber: 1, body: '' }),
        { kind: 'validation_failed', retryable: false },
      );
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('rejects comment body of 20001 characters without calling fetch', async () => {
      const { client, mockFetch } = makeClient();
      await expectApiError(
        client.createIssueComment({
          owner: 'acme',
          repo: 'repo',
          issueNumber: 1,
          body: 'b'.repeat(20_001),
        }),
        { kind: 'validation_failed', retryable: false },
      );
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('rejects comment body containing a NUL byte without calling fetch', async () => {
      const { client, mockFetch } = makeClient();
      await expectApiError(
        client.updateIssueComment({
          owner: 'acme',
          repo: 'repo',
          commentId: 1,
          body: 'hello\0world',
        }),
        { kind: 'validation_failed', retryable: false },
      );
      expect(mockFetch).not.toHaveBeenCalled();
    });
  });

  describe('401 token invalidation and single retry', () => {
    it('drops cached token on 401, fetches a fresh token, and succeeds on the second attempt', async () => {
      let tokenCounter = 0;
      let statusAttempts = 0;
      const seenAuthHeaders: string[] = [];

      const mockFetch = vi.fn<typeof globalThis.fetch>((input, init) => {
        const url = getUrl(input);
        if (url.endsWith('/installation')) {
          return Promise.resolve(jsonResponse({ id: 500 }, 200));
        }
        if (url.endsWith('/access_tokens')) {
          tokenCounter += 1;
          return Promise.resolve(
            jsonResponse({ token: `ghs_tok_${tokenCounter}`, expires_at: expiresAtIso }, 201),
          );
        }
        statusAttempts += 1;
        seenAuthHeaders.push((init?.headers as Record<string, string>)['Authorization'] ?? '');
        if (statusAttempts === 1) {
          return Promise.resolve(jsonResponse({ message: 'Bad credentials' }, 401));
        }
        return Promise.resolve(jsonResponse({}, 201));
      });

      const client = createGithubWriteClient({
        appId: 123,
        privateKey,
        fetch: mockFetch,
        now: () => nowSeconds,
      });

      await client.createCommitStatus({
        owner: 'acme',
        repo: 'repo',
        sha: validSha,
        state: 'pending',
        description: 'Running',
        context: 'ci/grader',
      });

      expect(tokenCounter).toBe(2);
      expect(statusAttempts).toBe(2);
      expect(seenAuthHeaders).toEqual(['Bearer ghs_tok_1', 'Bearer ghs_tok_2']);
    });

    it('fails with unauthorized and retryable false after a second 401 in exactly two attempts', async () => {
      let tokenCounter = 0;
      let apiAttempts = 0;

      const mockFetch = vi.fn<typeof globalThis.fetch>((input) => {
        const url = getUrl(input);
        if (url.endsWith('/installation')) {
          return Promise.resolve(jsonResponse({ id: 500 }, 200));
        }
        if (url.endsWith('/access_tokens')) {
          tokenCounter += 1;
          return Promise.resolve(
            jsonResponse({ token: `ghs_tok_${tokenCounter}`, expires_at: expiresAtIso }, 201),
          );
        }
        apiAttempts += 1;
        return Promise.resolve(jsonResponse({ message: 'Bad credentials' }, 401));
      });

      const client = createGithubWriteClient({
        appId: 123,
        privateKey,
        fetch: mockFetch,
        now: () => nowSeconds,
      });

      await expectApiError(
        client.createIssueComment({
          owner: 'acme',
          repo: 'repo',
          issueNumber: 1,
          body: 'hi',
        }),
        { kind: 'unauthorized', status: 401, retryable: false },
      );

      expect(tokenCounter).toBe(2);
      expect(apiAttempts).toBe(2);
    });
  });

  describe('rate limits and 403 permission denied', () => {
    function makeStatusClient(responseFactory: () => Response) {
      const mockFetch = vi.fn<typeof globalThis.fetch>((input) => {
        const url = getUrl(input);
        if (url.endsWith('/installation')) {
          return Promise.resolve(jsonResponse({ id: 500 }, 200));
        }
        if (url.endsWith('/access_tokens')) {
          return Promise.resolve(jsonResponse({ token: 'ghs_tok', expires_at: expiresAtIso }, 201));
        }
        return Promise.resolve(responseFactory());
      });
      return createGithubWriteClient({
        appId: 123,
        privateKey,
        fetch: mockFetch,
        now: () => nowSeconds,
      });
    }

    it('maps 403 with x-ratelimit-remaining 0 and retry-after to rate_limited', async () => {
      const client = makeStatusClient(() =>
        jsonResponse({ message: 'rate limited' }, 403, {
          'x-ratelimit-remaining': '0',
          'retry-after': '120',
          'x-ratelimit-reset': String(nowSeconds + 999),
        }),
      );

      await expectApiError(
        client.createCommitStatus({
          owner: 'acme',
          repo: 'repo',
          sha: validSha,
          state: 'success',
          description: 'ok',
          context: 'ci/test',
        }),
        { kind: 'rate_limited', status: 403, retryable: true, retryAfterSeconds: 120 },
      );
    });

    it('maps 429 with x-ratelimit-reset to rate_limited and clamps to 1..3600', async () => {
      const client = makeStatusClient(() =>
        jsonResponse({ message: 'too many requests' }, 429, {
          'x-ratelimit-reset': String(nowSeconds + 7200),
        }),
      );

      await expectApiError(
        client.createIssueComment({ owner: 'acme', repo: 'repo', issueNumber: 1, body: 'hi' }),
        { kind: 'rate_limited', status: 429, retryable: true, retryAfterSeconds: 3600 },
      );
    });

    it('clamps small retry-after values up to 1 second', async () => {
      const client = makeStatusClient(() =>
        jsonResponse({ message: 'too many requests' }, 429, { 'retry-after': '0' }),
      );

      await expectApiError(
        client.createIssueComment({ owner: 'acme', repo: 'repo', issueNumber: 1, body: 'hi' }),
        { kind: 'rate_limited', status: 429, retryable: true, retryAfterSeconds: 1 },
      );
    });

    it('maps plain 403 without rate limit headers to permission_denied and not retryable', async () => {
      const client = makeStatusClient(() =>
        jsonResponse({ message: 'Resource not accessible by integration' }, 403),
      );

      await expectApiError(
        client.createIssueComment({ owner: 'acme', repo: 'repo', issueNumber: 1, body: 'hi' }),
        { kind: 'permission_denied', status: 403, retryable: false },
      );
    });
  });

  describe('HTTP status, network, timeout, redirect, and response validation errors', () => {
    function makeClientWithApiBehavior(handler: () => Promise<Response>, timeoutMs = 10_000) {
      const mockFetch = vi.fn<typeof globalThis.fetch>((input) => {
        const url = getUrl(input);
        if (url.endsWith('/installation')) {
          return Promise.resolve(jsonResponse({ id: 500 }, 200));
        }
        if (url.endsWith('/access_tokens')) {
          return Promise.resolve(jsonResponse({ token: 'ghs_tok', expires_at: expiresAtIso }, 201));
        }
        return handler();
      });

      return createGithubWriteClient({
        appId: 123,
        privateKey,
        fetch: mockFetch,
        now: () => nowSeconds,
        timeoutMs,
      });
    }

    it('maps 404 to not_found, not retryable', async () => {
      const client = makeClientWithApiBehavior(() => Promise.resolve(jsonResponse({}, 404)));
      await expectApiError(
        client.updateIssueComment({ owner: 'acme', repo: 'repo', commentId: 1, body: 'hi' }),
        { kind: 'not_found', status: 404, retryable: false },
      );
    });

    it('maps 422 to validation_failed, not retryable', async () => {
      const client = makeClientWithApiBehavior(() => Promise.resolve(jsonResponse({}, 422)));
      await expectApiError(
        client.createCommitStatus({
          owner: 'acme',
          repo: 'repo',
          sha: validSha,
          state: 'success',
          description: 'ok',
          context: 'ci/test',
        }),
        { kind: 'validation_failed', status: 422, retryable: false },
      );
    });

    it('maps 500 to server_error, retryable', async () => {
      const client = makeClientWithApiBehavior(() => Promise.resolve(jsonResponse({}, 500)));
      await expectApiError(
        client.createIssueComment({ owner: 'acme', repo: 'repo', issueNumber: 1, body: 'hi' }),
        { kind: 'server_error', status: 500, retryable: true },
      );
    });

    it('maps 502 to server_error, retryable', async () => {
      const client = makeClientWithApiBehavior(() => Promise.resolve(jsonResponse({}, 502)));
      await expectApiError(
        client.createIssueComment({ owner: 'acme', repo: 'repo', issueNumber: 1, body: 'hi' }),
        { kind: 'server_error', status: 502, retryable: true },
      );
    });

    it('maps network error to network, retryable', async () => {
      const client = makeClientWithApiBehavior(() => Promise.reject(new TypeError('fetch failed')));
      await expectApiError(
        client.createIssueComment({ owner: 'acme', repo: 'repo', issueNumber: 1, body: 'hi' }),
        { kind: 'network', retryable: true },
      );
    });

    it('maps hung fetch to timeout, retryable', async () => {
      const client = makeClientWithApiBehavior(() => new Promise<Response>(() => {}), 15);
      await expectApiError(
        client.createIssueComment({ owner: 'acme', repo: 'repo', issueNumber: 1, body: 'hi' }),
        { kind: 'timeout', retryable: true },
      );
    });

    it('maps 2xx comment response missing id to invalid_response, not retryable', async () => {
      const client = makeClientWithApiBehavior(() =>
        Promise.resolve(jsonResponse({ body: 'ok' }, 201)),
      );
      await expectApiError(
        client.createIssueComment({ owner: 'acme', repo: 'repo', issueNumber: 1, body: 'hi' }),
        { kind: 'invalid_response', status: 201, retryable: false },
      );
    });

    it('fails without following redirects when a 3xx response is returned', async () => {
      const client = makeClientWithApiBehavior(() =>
        Promise.resolve(
          new Response(null, { status: 302, headers: { Location: 'https://evil.example' } }),
        ),
      );
      await expectApiError(
        client.createIssueComment({ owner: 'acme', repo: 'repo', issueNumber: 1, body: 'hi' }),
        { kind: 'invalid_response', status: 302, retryable: false },
      );
    });
  });

  describe('secret redaction in errors and logs', () => {
    const failureScenarios: Array<{
      name: string;
      status: number;
      headers?: Record<string, string>;
      networkError?: boolean;
      timeout?: boolean;
      invalid2xx?: boolean;
    }> = [
      { name: '401 unauthorized', status: 401 },
      { name: '403 permission_denied', status: 403 },
      { name: '403 rate_limited', status: 403, headers: { 'x-ratelimit-remaining': '0' } },
      { name: '429 rate_limited', status: 429, headers: { 'retry-after': '30' } },
      { name: '404 not_found', status: 404 },
      { name: '422 validation_failed', status: 422 },
      { name: '500 server_error', status: 500 },
      { name: '502 server_error', status: 502 },
      { name: 'network error', status: 0, networkError: true },
      { name: 'timeout', status: 0, timeout: true },
      { name: '2xx invalid_response', status: 201, invalid2xx: true },
    ];

    for (const scenario of failureScenarios) {
      it(`leaks no secrets or bodies in errors or logs on ${scenario.name}`, async () => {
        const tokenCanary = 'CANARY_INSTALLATION_TOKEN_SECRET';
        const commentBodyCanary = 'CANARY_COMMENT_BODY_SECRET';
        const responseBodyCanary = 'CANARY_RESPONSE_BODY_SECRET';
        let capturedJwt = '';

        const { logger, entries } = createCapturingLogger();

        const mockFetch = vi.fn<typeof globalThis.fetch>((input, init) => {
          const url = getUrl(input);
          const authHeader = (init?.headers as Record<string, string>)['Authorization'] ?? '';
          if (url.endsWith('/installation')) {
            capturedJwt = authHeader.replace(/^Bearer /, '');
            return Promise.resolve(jsonResponse({ id: 500 }, 200));
          }
          if (url.endsWith('/access_tokens')) {
            return Promise.resolve(
              jsonResponse({ token: tokenCanary, expires_at: expiresAtIso }, 201),
            );
          }
          if (scenario.networkError) {
            return Promise.reject(new Error(`boom ${responseBodyCanary} ${tokenCanary}`));
          }
          if (scenario.timeout) {
            return new Promise<Response>(() => {});
          }
          if (scenario.invalid2xx) {
            return Promise.resolve(jsonResponse({ leak: responseBodyCanary }, 201));
          }
          return Promise.resolve(
            jsonResponse({ message: responseBodyCanary }, scenario.status, scenario.headers),
          );
        });

        const client = createGithubWriteClient({
          appId: 123,
          privateKey,
          fetch: mockFetch,
          now: () => nowSeconds,
          logger,
          timeoutMs: scenario.timeout ? 10 : 10_000,
        });

        let caught: unknown;
        try {
          await client.createIssueComment({
            owner: 'acme',
            repo: 'repo',
            issueNumber: 1,
            body: commentBodyCanary,
          });
        } catch (err: unknown) {
          caught = err;
        }

        expect(caught).toBeInstanceOf(GithubApiError);
        const err = caught as GithubApiError;

        const errorSurface = [err.message, String(err), JSON.stringify(err)].join('\n');
        const logSurface = JSON.stringify(entries);

        for (const canary of [
          privateKeyCanary,
          capturedJwt,
          tokenCanary,
          commentBodyCanary,
          responseBodyCanary,
        ]) {
          expect(canary.length).toBeGreaterThan(10);
          expect(errorSurface).not.toContain(canary);
          expect(logSurface).not.toContain(canary);
        }
      });
    }
  });
});
