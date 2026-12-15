import { chmodSync, mkdtempSync, realpathSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import {
  SubmissionArchiveError,
  extractTarGzSafely,
  resolveArchiveLimits,
  type ArchiveLimits,
} from './tar-extract.js';
import { SandboxInputError, type SandboxLogger } from './types.js';

const REPO_FULL_NAME_REGEX = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
const COMMIT_SHA_REGEX = /^[0-9a-f]{40}$/;
const DEFAULT_API_BASE_URL = 'https://api.github.com';
const DEFAULT_FETCH_TIMEOUT_MS = 30_000;

export interface SubmissionTokenProvider {
  getInstallationToken(
    installationId: number,
    options?: { repositories?: string[]; permissions?: Record<string, 'read' | 'write'> },
  ): Promise<{ token: string; expiresAt: Date }>;
}

export interface FetchAndExtractSubmissionOptions {
  repo: string;
  commitSha: string;
  installationId: number;
  sandboxRoot: string;
  tokenProvider: SubmissionTokenProvider;
  fetch?: typeof globalThis.fetch;
  apiBaseUrl?: string;
  timeoutMs?: number;
  limits?: ArchiveLimits;
  logger?: SandboxLogger;
}

export interface ExtractedSubmissionWorkspace {
  workspaceDir: string;
  entryCount: number;
  totalBytes: number;
  cleanup(): void;
}

/**
 * Error thrown when downloading a submission tarball from GitHub fails.
 */
export class SubmissionFetchError extends Error {
  constructor(
    message: string,
    readonly statusCode?: number,
  ) {
    super(message);
    this.name = 'SubmissionFetchError';
  }
}

function validateFetchInputs(options: FetchAndExtractSubmissionOptions): {
  owner: string;
  repoName: string;
  realRoot: string;
} {
  if (
    typeof options.repo !== 'string' ||
    options.repo.includes('..') ||
    !REPO_FULL_NAME_REGEX.test(options.repo)
  ) {
    throw new SandboxInputError('Invalid GitHub repository name');
  }

  const [owner, repoName] = options.repo.split('/');
  if (!owner || !repoName || owner === '.' || repoName === '.') {
    throw new SandboxInputError('Invalid GitHub repository segments');
  }

  if (typeof options.commitSha !== 'string' || !COMMIT_SHA_REGEX.test(options.commitSha)) {
    throw new SandboxInputError('Invalid commit SHA');
  }

  if (
    typeof options.installationId !== 'number' ||
    !Number.isSafeInteger(options.installationId) ||
    options.installationId <= 0
  ) {
    throw new SandboxInputError('Invalid GitHub installation ID');
  }

  if (typeof options.sandboxRoot !== 'string' || options.sandboxRoot.length === 0) {
    throw new SandboxInputError('Invalid sandboxRoot');
  }

  let realRoot: string;
  try {
    realRoot = realpathSync(options.sandboxRoot);
    if (!statSync(realRoot).isDirectory()) {
      throw new SandboxInputError('sandboxRoot is not a directory');
    }
  } catch (err: unknown) {
    if (err instanceof SandboxInputError) {
      throw err;
    }
    throw new SandboxInputError('sandboxRoot does not exist');
  }

  return { owner, repoName, realRoot };
}

async function readBoundedResponseBuffer(
  response: Response,
  maxCompressedBytes: number,
  controller: AbortController,
): Promise<Buffer> {
  if (!response.body) {
    const ab = await response.arrayBuffer();
    if (ab.byteLength > maxCompressedBytes) {
      throw new SubmissionArchiveError('Compressed archive exceeds maxCompressedBytes');
    }
    return Buffer.from(ab);
  }

  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    if (value) {
      total += value.byteLength;
      if (total > maxCompressedBytes) {
        controller.abort();
        await reader.cancel().catch(() => undefined);
        throw new SubmissionArchiveError('Compressed archive exceeds maxCompressedBytes');
      }
      chunks.push(Buffer.from(value));
    }
  }

  return Buffer.concat(chunks, total);
}

/**
 * Download a commit tarball from GitHub using a repo-scoped read-only installation token
 * and extract it safely into a fresh directory inside `sandboxRoot`.
 * Removes the directory automatically if download or extraction fails.
 */
export async function fetchAndExtractSubmission(
  options: FetchAndExtractSubmissionOptions,
): Promise<ExtractedSubmissionWorkspace> {
  const { owner, repoName, realRoot } = validateFetchInputs(options);
  const limits = resolveArchiveLimits(options.limits);
  const fetchFn = options.fetch ?? globalThis.fetch;
  const apiBaseUrl = (options.apiBaseUrl ?? DEFAULT_API_BASE_URL).replace(/\/+$/, '');
  const timeoutMs = options.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;

  // Request an installation token scoped strictly to this repository and read-only contents.
  const { token } = await options.tokenProvider.getInstallationToken(options.installationId, {
    repositories: [repoName],
    permissions: { contents: 'read' },
  });

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const url = `${apiBaseUrl}/repos/${owner}/${repoName}/tarball/${options.commitSha}`;

  let workspaceDir: string | undefined;
  try {
    const response = await fetchFn(url, {
      method: 'GET',
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${token}`,
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'challenge-auto-grader',
      },
      redirect: 'follow',
      signal: controller.signal,
    });

    if (!response.ok) {
      throw new SubmissionFetchError(
        `GitHub tarball download failed with status ${response.status}`,
        response.status,
      );
    }

    const archiveBuffer = await readBoundedResponseBuffer(
      response,
      limits.maxCompressedBytes,
      controller,
    );

    workspaceDir = mkdtempSync(join(realRoot, 'sub-'));
    // mkdtempSync creates 0700; sandbox containers run as 65534:65534 and need read/execute access.
    chmodSync(workspaceDir, 0o755);
    const { entryCount, totalBytes } = extractTarGzSafely(archiveBuffer, workspaceDir, {
      limits,
      stripComponents: 1,
    });

    options.logger?.info(
      { installationId: options.installationId, entryCount, totalBytes },
      'Submission archive downloaded and extracted',
    );

    const extractedDir = workspaceDir;
    return {
      workspaceDir: extractedDir,
      entryCount,
      totalBytes,
      cleanup(): void {
        rmSync(extractedDir, { recursive: true, force: true });
      },
    };
  } catch (err: unknown) {
    if (workspaceDir !== undefined) {
      rmSync(workspaceDir, { recursive: true, force: true });
    }
    if (err instanceof SubmissionFetchError || err instanceof SubmissionArchiveError) {
      throw err;
    }
    throw new SubmissionFetchError('Failed to download submission tarball');
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Download and extract a submission into a fresh workspace directory, run `fn`,
 * and always remove the workspace directory afterwards.
 */
export async function withSubmissionWorkspace<T>(
  options: FetchAndExtractSubmissionOptions,
  fn: (workspace: ExtractedSubmissionWorkspace) => Promise<T>,
): Promise<T> {
  const workspace = await fetchAndExtractSubmission(options);
  try {
    return await fn(workspace);
  } finally {
    workspace.cleanup();
  }
}
