import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PrismaClient } from '@grader/db';
import { createRunnerRegistry } from '@grader/runners';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  RepoTooLargeError,
  buildSafeGitCloneArgs,
  checkRepositorySize,
} from './repo-size-guard.js';
import { createRunnerHandler } from './runner-handler.js';

describe('repo-size-guard', () => {
  let sandboxRoot: string;

  beforeAll(() => {
    sandboxRoot = mkdtempSync(join(tmpdir(), 'repo-size-guard-'));
  });

  afterAll(() => {
    rmSync(sandboxRoot, { recursive: true, force: true });
  });

  it('allows repositories within MAX_REPO_SIZE_KB and rejects oversized ones before cloning', async () => {
    const tokenProvider = {
      getInstallationToken: vi.fn(() =>
        Promise.resolve({ token: 'ghs_test_token', expiresAt: new Date(Date.now() + 60_000) }),
      ),
    };

    const okFetch = vi.fn(() =>
      Promise.resolve(new Response(JSON.stringify({ size: 2048 }), { status: 200 })),
    );
    await expect(
      checkRepositorySize({
        owner: 'example-org',
        repoName: 'go-tasks-api',
        installationId: 42,
        tokenProvider,
        maxRepoSizeKb: 51_200,
        fetch: okFetch,
      }),
    ).resolves.toEqual({ sizeKb: 2048 });

    const bigFetch = vi.fn(() =>
      Promise.resolve(new Response(JSON.stringify({ size: 80_000 }), { status: 200 })),
    );
    await expect(
      checkRepositorySize({
        owner: 'example-org',
        repoName: 'go-tasks-api',
        installationId: 42,
        tokenProvider,
        maxRepoSizeKb: 51_200,
        fetch: bigFetch,
      }),
    ).rejects.toBeInstanceOf(RepoTooLargeError);
  });

  it('builds shallow --depth=1 git clone arguments', () => {
    expect(buildSafeGitCloneArgs('https://github.com/org/repo.git', '/tmp/ws')).toEqual([
      'clone',
      '--depth=1',
      '--single-branch',
      'https://github.com/org/repo.git',
      '/tmp/ws',
    ]);
  });

  it('returns failed with repo_too_large and scored=undefined so no false 0 score is persisted', async () => {
    const submissionId = '11111111-1111-4111-8111-111111111111';
    const runId = '22222222-2222-4222-8222-222222222222';
    const fetchSubmission = vi.fn();

    const db = {
      submission: {
        findUnique: vi.fn(() =>
          Promise.resolve({
            commitSha: 'a'.repeat(40),
            challenge: {
              id: '33333333-3333-4333-8333-333333333333',
              repo: 'example-org/go-tasks-api',
              runnerType: 'go-api',
              config: {},
            },
          }),
        ),
      },
    } as unknown as PrismaClient;

    const registry = createRunnerRegistry();
    registry.register({
      id: 'go-api',
      run: vi.fn(),
    });

    const handler = createRunnerHandler({
      db,
      registry,
      github: {
        getRepositoryInstallationId: vi.fn(() => Promise.resolve(99)),
        getInstallationToken: vi.fn(() =>
          Promise.resolve({ token: 'ghs_secret', expiresAt: new Date(Date.now() + 60_000) }),
        ),
        invalidateInstallationToken: vi.fn(),
      },
      sandboxRoot,
      logger: {
        info: () => undefined,
        warn: () => undefined,
        error: () => undefined,
      },
      checkRepositorySize: () => Promise.reject(new RepoTooLargeError(75_000, 51_200)),
      fetchAndExtractSubmission: fetchSubmission,
    });

    const result = await handler({
      submissionId,
      runId,
      signal: new AbortController().signal,
    });

    expect(result).toEqual({
      outcome: 'failed',
      failureReason: 'repo_too_large',
    });
    expect(result.scored).toBeUndefined();
    expect(fetchSubmission).not.toHaveBeenCalled();
  });
});
