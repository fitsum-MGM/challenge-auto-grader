import type { KeyObject } from 'node:crypto';
import { z } from 'zod';
import { GitHubAuthError, GithubApiError } from './errors.js';
import {
  createInstallationTokenProvider,
  type GithubLogger,
  type InstallationTokenOptions,
} from './installation-token.js';

export type CommitStatusState = 'pending' | 'success' | 'failure' | 'error';

export interface GithubWriteClientConfig {
  appId: number;
  privateKey: KeyObject;
  fetch?: typeof globalThis.fetch;
  now?: () => number;
  logger?: GithubLogger;
  apiBaseUrl?: string;
  timeoutMs?: number;
}

export interface CreateCommitStatusInput {
  owner: string;
  repo: string;
  sha: string;
  state: CommitStatusState;
  description: string;
  context: string;
}

export interface CreateIssueCommentInput {
  owner: string;
  repo: string;
  issueNumber: number;
  body: string;
}

export interface UpdateIssueCommentInput {
  owner: string;
  repo: string;
  commentId: number;
  body: string;
}

export interface IssueCommentResult {
  id: number;
}

export interface GithubWriteClient {
  createCommitStatus(input: CreateCommitStatusInput): Promise<void>;
  createIssueComment(input: CreateIssueCommentInput): Promise<IssueCommentResult>;
  updateIssueComment(input: UpdateIssueCommentInput): Promise<IssueCommentResult>;
}

const DEFAULT_API_BASE_URL = 'https://api.github.com';
const DEFAULT_TIMEOUT_MS = 10_000;
const GITHUB_API_VERSION = '2022-11-28';
const USER_AGENT = 'challenge-auto-grader';

const OWNER_PATTERN = /^[A-Za-z0-9-]{1,39}$/;
const REPO_PATTERN = /^[A-Za-z0-9_.-]{1,100}$/;
const SHA_PATTERN = /^[0-9a-f]{40}$/;
const CONTEXT_PATTERN = /^[a-z0-9/_-]{1,64}$/;
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS_PATTERN = /[\x00-\x1f\x7f]/;
const VALID_STATES = new Set<CommitStatusState>(['pending', 'success', 'failure', 'error']);
const MAX_COMMENT_BODY_LENGTH = 20_000;
const MIN_RETRY_AFTER_SECONDS = 1;
const MAX_RETRY_AFTER_SECONDS = 3600;

const commentResponseSchema = z.object({
  id: z
    .number()
    .int()
    .positive()
    .refine((value) => Number.isSafeInteger(value)),
});

function validationError(): GithubApiError {
  return new GithubApiError({ kind: 'validation_failed', retryable: false });
}

function validateOwnerAndRepo(owner: string, repo: string): void {
  if (typeof owner !== 'string' || !OWNER_PATTERN.test(owner)) {
    throw validationError();
  }
  if (typeof repo !== 'string' || !REPO_PATTERN.test(repo) || repo === '.' || repo === '..') {
    throw validationError();
  }
}

function validatePositiveSafeInt(value: number): void {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    throw validationError();
  }
}

function validateCommentBody(body: string): void {
  if (
    typeof body !== 'string' ||
    body.length < 1 ||
    body.length > MAX_COMMENT_BODY_LENGTH ||
    body.includes('\0')
  ) {
    throw validationError();
  }
}

function validateCommitStatusInput(input: CreateCommitStatusInput): void {
  validateOwnerAndRepo(input.owner, input.repo);
  if (typeof input.sha !== 'string' || !SHA_PATTERN.test(input.sha)) {
    throw validationError();
  }
  if (!VALID_STATES.has(input.state)) {
    throw validationError();
  }
  if (
    typeof input.description !== 'string' ||
    input.description.length < 1 ||
    input.description.length > 140 ||
    CONTROL_CHARS_PATTERN.test(input.description)
  ) {
    throw validationError();
  }
  if (typeof input.context !== 'string' || !CONTEXT_PATTERN.test(input.context)) {
    throw validationError();
  }
}

function clampRetryAfter(seconds: number): number {
  return Math.min(MAX_RETRY_AFTER_SECONDS, Math.max(MIN_RETRY_AFTER_SECONDS, Math.ceil(seconds)));
}

function parseRetryAfterSeconds(headers: Headers, nowSeconds: number): number | undefined {
  const retryAfter = headers.get('retry-after');
  if (retryAfter !== null && retryAfter.trim() !== '') {
    const trimmed = retryAfter.trim();
    if (/^-?\d+$/.test(trimmed)) {
      return clampRetryAfter(Number(trimmed));
    }
    const dateMs = Date.parse(trimmed);
    if (!Number.isNaN(dateMs)) {
      return clampRetryAfter((dateMs - nowSeconds * 1000) / 1000);
    }
  }

  const rateLimitReset = headers.get('x-ratelimit-reset');
  if (rateLimitReset !== null && rateLimitReset.trim() !== '') {
    const resetEpoch = Number(rateLimitReset.trim());
    if (Number.isFinite(resetEpoch)) {
      return clampRetryAfter(resetEpoch - nowSeconds);
    }
  }

  return undefined;
}

function mapStatusToError(response: Response, nowSeconds: number): GithubApiError {
  const status = response.status;

  if (status === 401) {
    return new GithubApiError({ kind: 'unauthorized', status, retryable: false });
  }

  if (status === 429) {
    return new GithubApiError({
      kind: 'rate_limited',
      status,
      retryAfterSeconds: parseRetryAfterSeconds(response.headers, nowSeconds),
      retryable: true,
    });
  }

  if (status === 403) {
    const remaining = response.headers.get('x-ratelimit-remaining');
    const retryAfter = response.headers.get('retry-after');
    if (remaining === '0' || (retryAfter !== null && retryAfter.trim() !== '')) {
      return new GithubApiError({
        kind: 'rate_limited',
        status,
        retryAfterSeconds: parseRetryAfterSeconds(response.headers, nowSeconds),
        retryable: true,
      });
    }
    return new GithubApiError({ kind: 'permission_denied', status, retryable: false });
  }

  if (status === 404) {
    return new GithubApiError({ kind: 'not_found', status, retryable: false });
  }

  if (status === 422) {
    return new GithubApiError({ kind: 'validation_failed', status, retryable: false });
  }

  if (status >= 500 && status <= 599) {
    return new GithubApiError({ kind: 'server_error', status, retryable: true });
  }

  return new GithubApiError({ kind: 'invalid_response', status, retryable: false });
}

function mapAuthError(err: GitHubAuthError): GithubApiError {
  switch (err.code) {
    case 'network_error':
      return new GithubApiError({ kind: 'network', retryable: true });
    case 'timeout':
      return new GithubApiError({ kind: 'timeout', retryable: true });
    case 'invalid_input':
      return new GithubApiError({ kind: 'validation_failed', retryable: false });
    case 'invalid_response':
      return new GithubApiError({ kind: 'invalid_response', retryable: false });
    case 'http_error': {
      const status = err.status;
      if (status === 401) {
        return new GithubApiError({ kind: 'unauthorized', status, retryable: false });
      }
      if (status === 403) {
        return new GithubApiError({ kind: 'permission_denied', status, retryable: false });
      }
      if (status === 404) {
        return new GithubApiError({ kind: 'not_found', status, retryable: false });
      }
      if (status === 422) {
        return new GithubApiError({ kind: 'validation_failed', status, retryable: false });
      }
      if (status === 429) {
        return new GithubApiError({ kind: 'rate_limited', status, retryable: true });
      }
      if (status !== undefined && status >= 500 && status <= 599) {
        return new GithubApiError({ kind: 'server_error', status, retryable: true });
      }
      return new GithubApiError({ kind: 'invalid_response', status, retryable: false });
    }
  }
}

/**
 * Creates a GitHub REST API write client for commit statuses and PR/issue comments.
 */
export function createGithubWriteClient(config: GithubWriteClientConfig): GithubWriteClient {
  const fetchFn = config.fetch ?? globalThis.fetch;
  const nowFn = config.now ?? (() => Math.floor(Date.now() / 1000));
  const apiBaseUrl = (config.apiBaseUrl ?? DEFAULT_API_BASE_URL).replace(/\/+$/, '');
  const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  const tokenProvider = createInstallationTokenProvider({
    appId: config.appId,
    privateKey: config.privateKey,
    fetch: fetchFn,
    now: nowFn,
    logger: config.logger,
    apiBaseUrl,
    timeoutMs,
  });

  function logEvent(
    operation: string,
    status: number | undefined,
    kind: string,
    isError: boolean,
  ): void {
    const entry: Record<string, unknown> = { operation, status, kind };
    if (isError) {
      if (config.logger?.error !== undefined) {
        config.logger.error(entry);
      } else if (config.logger?.warn !== undefined) {
        config.logger.warn(entry);
      } else {
        config.logger?.info(entry);
      }
    } else {
      config.logger?.info(entry);
    }
  }

  async function sendAuthorizedRequest(
    operation: string,
    owner: string,
    repo: string,
    method: 'POST' | 'PATCH',
    url: string,
    body: string,
    tokenOptions: InstallationTokenOptions,
  ): Promise<Response> {
    let installationId: number;
    try {
      installationId = await tokenProvider.getRepositoryInstallationId(owner, repo);
    } catch (err: unknown) {
      const mapped =
        err instanceof GitHubAuthError
          ? mapAuthError(err)
          : new GithubApiError({ kind: 'network', retryable: true });
      logEvent(operation, mapped.status, mapped.kind, true);
      throw mapped;
    }

    for (let attempt = 0; attempt < 2; attempt += 1) {
      let token: string;
      try {
        const tokenResult = await tokenProvider.getInstallationToken(installationId, tokenOptions);
        token = tokenResult.token;
      } catch (err: unknown) {
        const mapped =
          err instanceof GitHubAuthError
            ? mapAuthError(err)
            : new GithubApiError({ kind: 'network', retryable: true });
        logEvent(operation, mapped.status, mapped.kind, true);
        throw mapped;
      }

      const controller = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeoutPromise = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(new GithubApiError({ kind: 'timeout', retryable: true }));
        }, timeoutMs);
      });

      let response: Response;
      try {
        response = await Promise.race([
          fetchFn(url, {
            method,
            headers: {
              Authorization: `Bearer ${token}`,
              Accept: 'application/vnd.github+json',
              'Content-Type': 'application/json',
              'X-GitHub-Api-Version': GITHUB_API_VERSION,
              'User-Agent': USER_AGENT,
            },
            body,
            redirect: 'manual',
            signal: controller.signal,
          }),
          timeoutPromise,
        ]);
      } catch (err: unknown) {
        const mapped: GithubApiError =
          err instanceof GithubApiError
            ? err
            : err instanceof Error && (err.name === 'AbortError' || err.name === 'TimeoutError')
              ? new GithubApiError({ kind: 'timeout', retryable: true })
              : new GithubApiError({ kind: 'network', retryable: true });
        logEvent(operation, mapped.status, mapped.kind, true);
        throw mapped;
      } finally {
        if (timer !== undefined) {
          clearTimeout(timer);
        }
      }

      if (response.status === 401 && attempt === 0) {
        // Drop the stale cached installation token and retry once with a fresh token.
        tokenProvider.invalidateInstallationToken(installationId, tokenOptions);
        continue;
      }

      if (!response.ok || response.type === 'opaqueredirect') {
        const mapped = mapStatusToError(response, Math.floor(nowFn()));
        logEvent(operation, mapped.status, mapped.kind, true);
        throw mapped;
      }

      return response;
    }

    const fallback = new GithubApiError({ kind: 'unauthorized', status: 401, retryable: false });
    logEvent(operation, fallback.status, fallback.kind, true);
    throw fallback;
  }

  async function parseCommentResponse(
    operation: string,
    response: Response,
  ): Promise<IssueCommentResult> {
    let rawJson: unknown;
    try {
      rawJson = await response.json();
    } catch {
      const err = new GithubApiError({
        kind: 'invalid_response',
        status: response.status,
        retryable: false,
      });
      logEvent(operation, err.status, err.kind, true);
      throw err;
    }

    const parsed = commentResponseSchema.safeParse(rawJson);
    if (!parsed.success) {
      const err = new GithubApiError({
        kind: 'invalid_response',
        status: response.status,
        retryable: false,
      });
      logEvent(operation, err.status, err.kind, true);
      throw err;
    }

    logEvent(operation, response.status, 'ok', false);
    return { id: parsed.data.id };
  }

  return {
    async createCommitStatus(input: CreateCommitStatusInput): Promise<void> {
      validateCommitStatusInput(input);

      const operation = 'createCommitStatus';
      const url = `${apiBaseUrl}/repos/${encodeURIComponent(input.owner)}/${encodeURIComponent(input.repo)}/statuses/${input.sha}`;
      const body = JSON.stringify({
        state: input.state,
        description: input.description,
        context: input.context,
      });

      const response = await sendAuthorizedRequest(
        operation,
        input.owner,
        input.repo,
        'POST',
        url,
        body,
        {
          repositories: [input.repo],
          permissions: { statuses: 'write' },
        },
      );

      logEvent(operation, response.status, 'ok', false);
    },

    async createIssueComment(input: CreateIssueCommentInput): Promise<IssueCommentResult> {
      validateOwnerAndRepo(input.owner, input.repo);
      validatePositiveSafeInt(input.issueNumber);
      validateCommentBody(input.body);

      const operation = 'createIssueComment';
      const url = `${apiBaseUrl}/repos/${encodeURIComponent(input.owner)}/${encodeURIComponent(input.repo)}/issues/${input.issueNumber}/comments`;
      const body = JSON.stringify({ body: input.body });

      const response = await sendAuthorizedRequest(
        operation,
        input.owner,
        input.repo,
        'POST',
        url,
        body,
        {
          repositories: [input.repo],
          permissions: { pull_requests: 'write' },
        },
      );

      return parseCommentResponse(operation, response);
    },

    async updateIssueComment(input: UpdateIssueCommentInput): Promise<IssueCommentResult> {
      validateOwnerAndRepo(input.owner, input.repo);
      validatePositiveSafeInt(input.commentId);
      validateCommentBody(input.body);

      const operation = 'updateIssueComment';
      const url = `${apiBaseUrl}/repos/${encodeURIComponent(input.owner)}/${encodeURIComponent(input.repo)}/issues/comments/${input.commentId}`;
      const body = JSON.stringify({ body: input.body });

      const response = await sendAuthorizedRequest(
        operation,
        input.owner,
        input.repo,
        'PATCH',
        url,
        body,
        {
          repositories: [input.repo],
          permissions: { pull_requests: 'write' },
        },
      );

      return parseCommentResponse(operation, response);
    },
  };
}
