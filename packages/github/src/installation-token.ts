import type { KeyObject } from 'node:crypto';
import { z } from 'zod';
import { createAppJwt } from './app-jwt.js';
import { GitHubAuthError } from './errors.js';

export interface GithubLogger {
  info(obj: Record<string, unknown>, msg?: string): void;
  warn?(obj: Record<string, unknown>, msg?: string): void;
  error?(obj: Record<string, unknown>, msg?: string): void;
}

export interface InstallationTokenOptions {
  repositories?: string[];
  permissions?: Record<string, 'read' | 'write'>;
}

export interface InstallationTokenResult {
  token: string;
  expiresAt: Date;
}

export interface InstallationTokenProviderConfig {
  appId: number;
  privateKey: KeyObject;
  fetch?: typeof globalThis.fetch;
  now?: () => number;
  logger?: GithubLogger;
  apiBaseUrl?: string;
  timeoutMs?: number;
  refreshSkewSeconds?: number;
  installationIdCacheTtlSeconds?: number;
}

export interface InstallationTokenProvider {
  getInstallationToken(
    installationId: number,
    options?: InstallationTokenOptions,
  ): Promise<InstallationTokenResult>;
  invalidateInstallationToken(installationId: number, options?: InstallationTokenOptions): void;
  getRepositoryInstallationId(owner: string, repo: string): Promise<number>;
}

const REPO_NAME_PATTERN = /^[A-Za-z0-9_.-]{1,100}$/;
const PERMISSION_KEY_PATTERN = /^[a-z_]{1,50}$/;
const DEFAULT_API_BASE_URL = 'https://api.github.com';
const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_REFRESH_SKEW_SECONDS = 300;
const DEFAULT_INSTALLATION_ID_TTL_SECONDS = 3600;
const GITHUB_API_VERSION = '2022-11-28';
const USER_AGENT = 'challenge-auto-grader';

const tokenResponseSchema = z.object({
  token: z.string().min(1),
  expires_at: z.iso.datetime({ offset: true }),
});

const installationIdResponseSchema = z.object({
  id: z.number().int().positive(),
});

function validateOwnerOrRepo(segment: string): void {
  if (
    typeof segment !== 'string' ||
    !REPO_NAME_PATTERN.test(segment) ||
    segment.includes('..') ||
    segment === '.'
  ) {
    throw new GitHubAuthError('invalid_input');
  }
}

function validateInputs(installationId: number, options?: InstallationTokenOptions): void {
  if (
    typeof installationId !== 'number' ||
    !Number.isSafeInteger(installationId) ||
    installationId <= 0
  ) {
    throw new GitHubAuthError('invalid_input');
  }

  if (options === undefined) {
    return;
  }

  if (options.repositories !== undefined) {
    if (!Array.isArray(options.repositories)) {
      throw new GitHubAuthError('invalid_input');
    }
    for (const repo of options.repositories) {
      if (typeof repo !== 'string' || !REPO_NAME_PATTERN.test(repo) || repo.includes('..')) {
        throw new GitHubAuthError('invalid_input');
      }
    }
  }

  if (options.permissions !== undefined) {
    if (
      typeof options.permissions !== 'object' ||
      options.permissions === null ||
      Array.isArray(options.permissions)
    ) {
      throw new GitHubAuthError('invalid_input');
    }
    for (const [key, value] of Object.entries(options.permissions)) {
      if (!PERMISSION_KEY_PATTERN.test(key) || (value !== 'read' && value !== 'write')) {
        throw new GitHubAuthError('invalid_input');
      }
    }
  }
}

function buildCacheKey(installationId: number, options?: InstallationTokenOptions): string {
  const repositories =
    options?.repositories !== undefined ? [...options.repositories].sort() : undefined;
  const permissions =
    options?.permissions !== undefined
      ? Object.entries(options.permissions).sort(([a], [b]) => a.localeCompare(b))
      : undefined;

  return JSON.stringify({ installationId, repositories, permissions });
}

function buildRequestBody(options?: InstallationTokenOptions): string | undefined {
  if (options === undefined) {
    return undefined;
  }

  const body: {
    repositories?: string[];
    permissions?: Record<string, 'read' | 'write'>;
  } = {};

  if (options.repositories !== undefined) {
    body.repositories = options.repositories;
  }
  if (options.permissions !== undefined) {
    body.permissions = options.permissions;
  }

  if (body.repositories === undefined && body.permissions === undefined) {
    return undefined;
  }

  return JSON.stringify(body);
}

/**
 * Creates a caching, single-flight GitHub App installation token provider.
 */
export function createInstallationTokenProvider(
  config: InstallationTokenProviderConfig,
): InstallationTokenProvider {
  const fetchFn = config.fetch ?? globalThis.fetch;
  const nowFn = config.now ?? (() => Math.floor(Date.now() / 1000));
  const apiBaseUrl = (config.apiBaseUrl ?? DEFAULT_API_BASE_URL).replace(/\/+$/, '');
  const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const refreshSkewSeconds = config.refreshSkewSeconds ?? DEFAULT_REFRESH_SKEW_SECONDS;
  const installationIdTtlSeconds =
    config.installationIdCacheTtlSeconds ?? DEFAULT_INSTALLATION_ID_TTL_SECONDS;

  const cache = new Map<string, InstallationTokenResult>();
  const inFlight = new Map<string, Promise<InstallationTokenResult>>();
  const installationIdCache = new Map<string, { id: number; expiresAtSeconds: number }>();
  const installationIdInFlight = new Map<string, Promise<number>>();

  async function requestAppJson(
    url: string,
    method: 'GET' | 'POST',
    body?: string,
  ): Promise<unknown> {
    const jwt = await createAppJwt({
      appId: config.appId,
      privateKey: config.privateKey,
      now: nowFn,
    });

    const headers: Record<string, string> = {
      Authorization: `Bearer ${jwt}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': GITHUB_API_VERSION,
      'User-Agent': USER_AGENT,
    };
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
    }

    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new GitHubAuthError('timeout'));
      }, timeoutMs);
    });

    let response: Response;
    try {
      const requestInit: RequestInit = {
        method,
        headers,
        signal: controller.signal,
        ...(body !== undefined ? { body } : {}),
      };
      response = await Promise.race([fetchFn(url, requestInit), timeoutPromise]);
    } catch (err: unknown) {
      if (err instanceof GitHubAuthError) {
        throw err;
      }
      if (err instanceof Error && err.name === 'AbortError') {
        throw new GitHubAuthError('timeout');
      }
      throw new GitHubAuthError('network_error');
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    }

    if (!response.ok) {
      throw new GitHubAuthError('http_error', response.status);
    }

    try {
      return await response.json();
    } catch {
      throw new GitHubAuthError('invalid_response');
    }
  }

  async function fetchInstallationToken(
    installationId: number,
    options?: InstallationTokenOptions,
  ): Promise<InstallationTokenResult> {
    const url = `${apiBaseUrl}/app/installations/${installationId}/access_tokens`;
    const body = buildRequestBody(options);
    const rawJson = await requestAppJson(url, 'POST', body);

    const parsed = tokenResponseSchema.safeParse(rawJson);
    if (!parsed.success) {
      throw new GitHubAuthError('invalid_response');
    }

    const expiresAt = new Date(parsed.data.expires_at);
    const result: InstallationTokenResult = {
      token: parsed.data.token,
      expiresAt,
    };

    config.logger?.info(
      { installationId, expiresAt: expiresAt.toISOString() },
      'Fetched GitHub installation token',
    );

    return result;
  }

  async function fetchRepositoryInstallationId(owner: string, repo: string): Promise<number> {
    const url = `${apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/installation`;
    const rawJson = await requestAppJson(url, 'GET');

    const parsed = installationIdResponseSchema.safeParse(rawJson);
    if (!parsed.success) {
      throw new GitHubAuthError('invalid_response');
    }

    config.logger?.info(
      { owner, repo, installationId: parsed.data.id },
      'Resolved GitHub repository installation ID',
    );

    return parsed.data.id;
  }

  return {
    async getInstallationToken(
      installationId: number,
      options?: InstallationTokenOptions,
    ): Promise<InstallationTokenResult> {
      validateInputs(installationId, options);

      const cacheKey = buildCacheKey(installationId, options);
      const cached = cache.get(cacheKey);
      const nowSeconds = Math.floor(nowFn());

      if (cached !== undefined) {
        const expiresAtSeconds = Math.floor(cached.expiresAt.getTime() / 1000);
        if (expiresAtSeconds - nowSeconds > refreshSkewSeconds) {
          return cached;
        }
      }

      const existingFlight = inFlight.get(cacheKey);
      if (existingFlight !== undefined) {
        return existingFlight;
      }

      const promise = fetchInstallationToken(installationId, options)
        .then((result) => {
          cache.set(cacheKey, result);
          return result;
        })
        .finally(() => {
          inFlight.delete(cacheKey);
        });

      inFlight.set(cacheKey, promise);
      return promise;
    },

    invalidateInstallationToken(installationId: number, options?: InstallationTokenOptions): void {
      validateInputs(installationId, options);
      const cacheKey = buildCacheKey(installationId, options);
      cache.delete(cacheKey);
    },

    async getRepositoryInstallationId(owner: string, repo: string): Promise<number> {
      validateOwnerOrRepo(owner);
      validateOwnerOrRepo(repo);

      const cacheKey = `${owner}/${repo}`;
      const nowSeconds = Math.floor(nowFn());
      const cached = installationIdCache.get(cacheKey);
      if (cached !== undefined && cached.expiresAtSeconds > nowSeconds) {
        return cached.id;
      }

      const existingFlight = installationIdInFlight.get(cacheKey);
      if (existingFlight !== undefined) {
        return existingFlight;
      }

      const promise = fetchRepositoryInstallationId(owner, repo)
        .then((id) => {
          installationIdCache.set(cacheKey, {
            id,
            expiresAtSeconds: nowSeconds + installationIdTtlSeconds,
          });
          return id;
        })
        .finally(() => {
          installationIdInFlight.delete(cacheKey);
        });

      installationIdInFlight.set(cacheKey, promise);
      return promise;
    },
  };
}
