import { generateKeyPairSync } from 'node:crypto';
import { jwtVerify } from 'jose';
import { describe, expect, it, vi } from 'vitest';
import { GitHubAuthError } from './errors.js';
import { createInstallationTokenProvider, type GithubLogger } from './installation-token.js';

describe('createInstallationTokenProvider', () => {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const privateKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

  function createCapturingLogger(): {
    logger: GithubLogger;
    entries: Array<{ obj: Record<string, unknown>; msg?: string }>;
  } {
    const entries: Array<{ obj: Record<string, unknown>; msg?: string }> = [];
    return {
      entries,
      logger: {
        info: (obj, msg) => entries.push({ obj, msg }),
      },
    };
  }

  function jsonResponse(body: unknown, status = 201): Response {
    return new Response(JSON.stringify(body), {
      status,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  it('sends POST to the exact URL with valid app JWT, required headers, and no body when options are omitted', async () => {
    const nowSeconds = 1_700_000_000;
    const expiresAtIso = new Date((nowSeconds + 3600) * 1000).toISOString();
    const expectedToken = 'ghs_test_installation_token_abc123';

    let capturedUrl = '';
    let capturedInit: RequestInit | undefined;
    const mockFetch = vi.fn<typeof globalThis.fetch>((input, init) => {
      capturedUrl =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      capturedInit = init;
      return Promise.resolve(jsonResponse({ token: expectedToken, expires_at: expiresAtIso }));
    });

    const provider = createInstallationTokenProvider({
      appId: 4242,
      privateKey,
      fetch: mockFetch,
      now: () => nowSeconds,
      apiBaseUrl: 'https://api.github.com/',
    });

    const result = await provider.getInstallationToken(999);

    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(capturedUrl).toBe('https://api.github.com/app/installations/999/access_tokens');
    expect(capturedInit?.method).toBe('POST');
    expect(capturedInit?.body).toBeUndefined();

    const headers = capturedInit?.headers as Record<string, string>;
    expect(headers['Accept']).toBe('application/vnd.github+json');
    expect(headers['X-GitHub-Api-Version']).toBe('2022-11-28');
    expect(headers['User-Agent']).toBeTruthy();

    const authHeader = headers['Authorization'];
    expect(authHeader).toMatch(/^Bearer /);
    const jwt = authHeader.slice('Bearer '.length);
    const verified = await jwtVerify(jwt, publicKey, {
      currentDate: new Date(nowSeconds * 1000),
    });
    expect(verified.payload.iss).toBe('4242');

    expect(result.token).toBe(expectedToken);
    expect(result.expiresAt.toISOString()).toBe(expiresAtIso);
  });

  it('caches tokens within validity, refreshes within skew, and keys by installationId and options', async () => {
    let nowSeconds = 1_700_000_000;
    let callCount = 0;

    const mockFetch = vi.fn<typeof globalThis.fetch>(() => {
      callCount += 1;
      const expiresAtIso = new Date((nowSeconds + 3600) * 1000).toISOString();
      return Promise.resolve(
        jsonResponse({ token: `ghs_token_${callCount}`, expires_at: expiresAtIso }),
      );
    });

    const provider = createInstallationTokenProvider({
      appId: 4242,
      privateKey,
      fetch: mockFetch,
      now: () => nowSeconds,
      refreshSkewSeconds: 300,
    });

    const first = await provider.getInstallationToken(100);
    const second = await provider.getInstallationToken(100);
    expect(first.token).toBe(second.token);
    expect(mockFetch).toHaveBeenCalledTimes(1);

    // Advance clock so less than 300s remain (3600 - 3350 = 250s left <= 300s skew)
    nowSeconds += 3350;
    const refreshed = await provider.getInstallationToken(100);
    expect(refreshed.token).not.toBe(first.token);
    expect(mockFetch).toHaveBeenCalledTimes(2);

    // Different installationId -> separate cache entry
    await provider.getInstallationToken(200);
    expect(mockFetch).toHaveBeenCalledTimes(3);

    // Different options -> separate cache entry
    await provider.getInstallationToken(100, { repositories: ['repo-a'] });
    await provider.getInstallationToken(100, { repositories: ['repo-b'] });
    expect(mockFetch).toHaveBeenCalledTimes(5);
  });

  it('shares one in-flight request across 10 concurrent calls (single-flight)', async () => {
    let releaseFetch!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseFetch = resolve;
    });

    const mockFetch = vi.fn<typeof globalThis.fetch>(async () => {
      await gate;
      return jsonResponse({
        token: 'ghs_single_flight_token',
        expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      });
    });

    const provider = createInstallationTokenProvider({
      appId: 4242,
      privateKey,
      fetch: mockFetch,
    });

    const promises = Array.from({ length: 10 }, () => provider.getInstallationToken(555));
    releaseFetch();
    const results = await Promise.all(promises);

    expect(mockFetch).toHaveBeenCalledTimes(1);
    for (const res of results) {
      expect(res.token).toBe('ghs_single_flight_token');
    }
  });

  it('throws GitHubAuthError on 401, 404, 500, network errors, and timeouts without caching failures', async () => {
    for (const status of [401, 404, 500]) {
      const mockFetch = vi
        .fn<typeof globalThis.fetch>()
        .mockResolvedValueOnce(jsonResponse({ message: 'bad' }, status))
        .mockResolvedValueOnce(
          jsonResponse({
            token: 'ghs_recovered_token',
            expires_at: new Date(Date.now() + 3_600_000).toISOString(),
          }),
        );

      const provider = createInstallationTokenProvider({
        appId: 4242,
        privateKey,
        fetch: mockFetch,
      });

      await expect(provider.getInstallationToken(1)).rejects.toMatchObject({
        name: 'GitHubAuthError',
        code: 'http_error',
        status,
      });

      const recovered = await provider.getInstallationToken(1);
      expect(recovered.token).toBe('ghs_recovered_token');
      expect(mockFetch).toHaveBeenCalledTimes(2);
    }

    const netFetch = vi
      .fn<typeof globalThis.fetch>()
      .mockRejectedValueOnce(new Error('ECONNREFUSED'))
      .mockResolvedValueOnce(
        jsonResponse({
          token: 'ghs_after_net',
          expires_at: new Date(Date.now() + 3_600_000).toISOString(),
        }),
      );

    const netProvider = createInstallationTokenProvider({
      appId: 4242,
      privateKey,
      fetch: netFetch,
    });

    await expect(netProvider.getInstallationToken(2)).rejects.toMatchObject({
      name: 'GitHubAuthError',
      code: 'network_error',
    });
    expect((await netProvider.getInstallationToken(2)).token).toBe('ghs_after_net');

    const timeoutFetch = vi
      .fn<typeof globalThis.fetch>()
      .mockImplementationOnce(() => new Promise<Response>(() => undefined))
      .mockResolvedValueOnce(
        jsonResponse({
          token: 'ghs_after_timeout',
          expires_at: new Date(Date.now() + 3_600_000).toISOString(),
        }),
      );

    const timeoutProvider = createInstallationTokenProvider({
      appId: 4242,
      privateKey,
      fetch: timeoutFetch,
      timeoutMs: 15,
    });

    await expect(timeoutProvider.getInstallationToken(3)).rejects.toMatchObject({
      name: 'GitHubAuthError',
      code: 'timeout',
    });
    expect((await timeoutProvider.getInstallationToken(3)).token).toBe('ghs_after_timeout');
  });

  it('throws GitHubAuthError when response has missing token, non-string token, or invalid expires_at', async () => {
    const badPayloads = [
      { expires_at: '2026-12-01T00:00:00Z' },
      { token: 12345, expires_at: '2026-12-01T00:00:00Z' },
      { token: 'ghs_valid', expires_at: 'not-a-date' },
    ];

    for (const badBody of badPayloads) {
      const mockFetch = vi.fn<typeof globalThis.fetch>(() =>
        Promise.resolve(jsonResponse(badBody, 201)),
      );
      const provider = createInstallationTokenProvider({
        appId: 4242,
        privateKey,
        fetch: mockFetch,
      });

      await expect(provider.getInstallationToken(10)).rejects.toMatchObject({
        name: 'GitHubAuthError',
        code: 'invalid_response',
      });
    }
  });

  it('sends repositories and permissions in the body and rejects invalid inputs before calling fetch', async () => {
    let capturedBody: string | undefined;
    const mockFetch = vi.fn<typeof globalThis.fetch>((_input, init) => {
      capturedBody = typeof init?.body === 'string' ? init.body : undefined;
      return Promise.resolve(
        jsonResponse({
          token: 'ghs_scoped_token',
          expires_at: new Date(Date.now() + 3_600_000).toISOString(),
        }),
      );
    });

    const provider = createInstallationTokenProvider({
      appId: 4242,
      privateKey,
      fetch: mockFetch,
    });

    await provider.getInstallationToken(77, {
      repositories: ['node-crud-challenge'],
      permissions: { pull_requests: 'write', contents: 'read' },
    });

    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(JSON.parse(capturedBody ?? '{}')).toEqual({
      repositories: ['node-crud-challenge'],
      permissions: { pull_requests: 'write', contents: 'read' },
    });

    mockFetch.mockClear();

    const badInstallationIds = [0, -1, 1.5, '7' as unknown as number];
    for (const badId of badInstallationIds) {
      await expect(provider.getInstallationToken(badId)).rejects.toBeInstanceOf(GitHubAuthError);
    }

    const badRepos = ['../x', 'a b', '', 'a'.repeat(101)];
    for (const badRepo of badRepos) {
      await expect(
        provider.getInstallationToken(77, { repositories: [badRepo] }),
      ).rejects.toBeInstanceOf(GitHubAuthError);
    }

    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('never leaks private key, app JWT, or installation token in errors or logs', async () => {
    const nowSeconds = 1_700_000_000;
    const secretToken = 'ghs_super_secret_token_never_log_or_throw';
    const { logger, entries } = createCapturingLogger();

    const capturingFetch = vi.fn<typeof globalThis.fetch>();
    let lastJwt = '';

    capturingFetch.mockImplementationOnce((_input, init) => {
      const headers = init?.headers as Record<string, string>;
      lastJwt = headers['Authorization'].slice('Bearer '.length);
      return Promise.resolve(
        jsonResponse({
          token: secretToken,
          expires_at: new Date((nowSeconds + 3600) * 1000).toISOString(),
        }),
      );
    });

    const okProvider = createInstallationTokenProvider({
      appId: 4242,
      privateKey,
      fetch: capturingFetch,
      now: () => nowSeconds,
      logger,
    });

    await okProvider.getInstallationToken(123);

    const logText = JSON.stringify(entries);
    expect(logText).not.toContain(privateKeyPem);
    expect(logText).not.toContain(lastJwt);
    expect(logText).not.toContain(secretToken);

    const failureFetch = vi.fn<typeof globalThis.fetch>((_input, init) => {
      const headers = init?.headers as Record<string, string>;
      lastJwt = headers['Authorization'].slice('Bearer '.length);
      return Promise.resolve(new Response(`leaked ${lastJwt} ${secretToken}`, { status: 401 }));
    });

    const failingProvider = createInstallationTokenProvider({
      appId: 4242,
      privateKey,
      fetch: failureFetch,
      now: () => nowSeconds,
      logger,
    });

    try {
      await failingProvider.getInstallationToken(123);
      expect.fail('should have thrown');
    } catch (err) {
      expect(err).toBeInstanceOf(GitHubAuthError);
      const errObj = err as GitHubAuthError;
      const serialized = `${errObj.message} ${String(errObj)} ${JSON.stringify(errObj)}`;
      expect(serialized).not.toContain(privateKeyPem);
      expect(serialized).not.toContain(lastJwt);
      expect(serialized).not.toContain(secretToken);
    }
  });

  describe('getRepositoryInstallationId', () => {
    it('fetches and caches the installation id for a valid owner and repo', async () => {
      let nowSeconds = 1_700_000_000;
      const fetchMock = vi.fn<typeof globalThis.fetch>((input, init) => {
        expect(input).toBe('https://api.github.com/repos/my-org/node-crud/installation');
        expect(init?.method).toBe('GET');
        return Promise.resolve(
          new Response(JSON.stringify({ id: 987654 }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
        );
      });

      const provider = createInstallationTokenProvider({
        appId: 4242,
        privateKey,
        fetch: fetchMock,
        now: () => nowSeconds,
        installationIdCacheTtlSeconds: 600,
      });

      expect(await provider.getRepositoryInstallationId('my-org', 'node-crud')).toBe(987654);
      expect(await provider.getRepositoryInstallationId('my-org', 'node-crud')).toBe(987654);
      expect(fetchMock).toHaveBeenCalledTimes(1);

      nowSeconds += 601;
      expect(await provider.getRepositoryInstallationId('my-org', 'node-crud')).toBe(987654);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('throws GitHubAuthError http_error on 404 and 500 without leaking response body or JWT', async () => {
      for (const status of [404, 500]) {
        let lastJwt = '';
        const fetchMock = vi.fn<typeof globalThis.fetch>((_input, init) => {
          const headers = init?.headers as Record<string, string>;
          lastJwt = headers['Authorization'].slice('Bearer '.length);
          return Promise.resolve(new Response(`secret-body-${lastJwt}`, { status }));
        });
        const provider = createInstallationTokenProvider({
          appId: 4242,
          privateKey,
          fetch: fetchMock,
        });

        let caught: unknown;
        try {
          await provider.getRepositoryInstallationId('my-org', 'node-crud');
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(GitHubAuthError);
        expect((caught as GitHubAuthError).code).toBe('http_error');
        expect((caught as GitHubAuthError).status).toBe(status);
        expect((caught as GitHubAuthError).message).not.toContain(lastJwt);
        expect((caught as GitHubAuthError).message).not.toContain('secret-body');
      }
    });

    it('throws GitHubAuthError timeout when the request exceeds timeoutMs', async () => {
      const fetchMock = vi.fn<typeof globalThis.fetch>(() => new Promise(() => {}));
      const provider = createInstallationTokenProvider({
        appId: 4242,
        privateKey,
        fetch: fetchMock,
        timeoutMs: 30,
      });

      await expect(
        provider.getRepositoryInstallationId('my-org', 'node-crud'),
      ).rejects.toMatchObject({
        name: 'GitHubAuthError',
        code: 'timeout',
      });
    });

    it('throws GitHubAuthError invalid_response when response JSON has invalid shape', async () => {
      const fetchMock = vi.fn<typeof globalThis.fetch>(() =>
        Promise.resolve(new Response(JSON.stringify({ id: 'not-a-number' }), { status: 200 })),
      );
      const provider = createInstallationTokenProvider({
        appId: 4242,
        privateKey,
        fetch: fetchMock,
      });

      await expect(
        provider.getRepositoryInstallationId('my-org', 'node-crud'),
      ).rejects.toMatchObject({
        name: 'GitHubAuthError',
        code: 'invalid_response',
      });
    });

    it.each<[string, string]>([
      ['../evil', 'repo'],
      ['owner', '../evil'],
      ['owner/sub', 'repo'],
      ['owner', 'repo?x=1'],
      ['.', 'repo'],
      ['owner', ''],
      ['owner with space', 'repo'],
    ])('rejects hostile owner/repo (%s / %s) before any fetch', async (owner, repo) => {
      const fetchMock = vi.fn<typeof globalThis.fetch>();
      const provider = createInstallationTokenProvider({
        appId: 4242,
        privateKey,
        fetch: fetchMock,
      });

      await expect(provider.getRepositoryInstallationId(owner, repo)).rejects.toMatchObject({
        name: 'GitHubAuthError',
        code: 'invalid_input',
      });
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });
});
