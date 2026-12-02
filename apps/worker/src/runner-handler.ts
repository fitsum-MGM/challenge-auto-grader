import { randomBytes } from 'node:crypto';
import { lstatSync, mkdirSync, realpathSync, rmSync } from 'node:fs';
import { join, sep } from 'node:path';
import { type PrismaClient } from '@grader/db';
import { GitHubAuthError, type InstallationTokenProvider } from '@grader/github';
import {
  RunnerNotFoundError,
  RunnerOutputSchema,
  summarizeReport,
  type RunnerRegistry,
  type RunnerResult,
} from '@grader/runners';
import {
  SubmissionArchiveError,
  SubmissionFetchError,
  fetchAndExtractSubmission,
  type ExtractedSubmissionWorkspace,
  type FetchAndExtractSubmissionOptions,
} from '@grader/sandbox';
import { TransientHandlerError, type HandlerResult, type SubmissionHandler } from './handler.js';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const COMMIT_SHA_REGEX = /^[0-9a-f]{40}$/;
const REPO_FULL_NAME_REGEX = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
const ERROR_CODE_REGEX = /^[a-z0-9_]{1,40}$/;
const MAX_RUNNER_OUTPUT_BYTES = 128 * 1024;

export interface RunnerHandlerLogger {
  info(obj: Record<string, unknown>, msg?: string): void;
  warn(obj: Record<string, unknown>, msg?: string): void;
  error(obj: Record<string, unknown>, msg?: string): void;
}

export type SubmissionFetcher = (
  options: FetchAndExtractSubmissionOptions,
) => Promise<ExtractedSubmissionWorkspace>;

export interface CreateRunnerHandlerDeps {
  db: PrismaClient;
  registry: RunnerRegistry;
  github: InstallationTokenProvider;
  sandboxRoot: string;
  logger: RunnerHandlerLogger;
  fetchAndExtractSubmission?: SubmissionFetcher;
}

function parseValidRepo(repo: string): { owner: string; repoName: string } | null {
  if (typeof repo !== 'string' || repo.includes('..') || !REPO_FULL_NAME_REGEX.test(repo)) {
    return null;
  }
  const [owner, repoName] = repo.split('/');
  if (!owner || !repoName || owner === '.' || repoName === '.') {
    return null;
  }
  return { owner, repoName };
}

function isPathInsideRoot(candidatePath: string, realRoot: string): boolean {
  const prefix = realRoot === sep ? sep : `${realRoot}${sep}`;
  return candidatePath.startsWith(prefix);
}

/**
 * Create a fresh per-run workspace directory guaranteed to stay inside sandboxRoot.
 */
export function createRunWorkspaceDir(
  sandboxRoot: string,
  runId: string,
): { realRoot: string; workspaceDir: string } {
  if (!UUID_REGEX.test(runId)) {
    throw new Error('Invalid runId for workspace directory');
  }
  const realRoot = realpathSync(sandboxRoot);
  const dirName = `run-${runId}-${randomBytes(6).toString('hex')}`;
  const workspaceDir = join(realRoot, dirName);
  if (!isPathInsideRoot(workspaceDir, realRoot)) {
    throw new Error('Workspace path escapes sandboxRoot');
  }
  mkdirSync(workspaceDir, { mode: 0o755 });
  return { realRoot, workspaceDir };
}

function removeRunWorkspace(workspaceDir: string, realRoot: string): void {
  if (!isPathInsideRoot(workspaceDir, realRoot)) {
    return;
  }
  try {
    const st = lstatSync(workspaceDir);
    if (st.isSymbolicLink()) {
      return;
    }
    rmSync(workspaceDir, { recursive: true, force: true });
  } catch {
    // Directory already absent.
  }
}

/**
 * Create the production SubmissionHandler that fetches candidate code, runs it in the
 * selected ChallengeRunner, and stores validated runner_output on the GradingRun.
 */
export function createRunnerHandler(deps: CreateRunnerHandlerDeps): SubmissionHandler {
  const fetchSubmission = deps.fetchAndExtractSubmission ?? fetchAndExtractSubmission;

  return async ({ submissionId, runId, signal }): Promise<HandlerResult> => {
    if (!UUID_REGEX.test(submissionId) || !UUID_REGEX.test(runId)) {
      return { outcome: 'error', failureReason: 'invalid_submission' };
    }

    const submission = await deps.db.submission.findUnique({
      where: { id: submissionId },
      select: {
        commitSha: true,
        challenge: {
          select: {
            repo: true,
            runnerType: true,
          },
        },
      },
    });

    if (!submission || !COMMIT_SHA_REGEX.test(submission.commitSha)) {
      return { outcome: 'error', failureReason: 'invalid_submission' };
    }

    const parsedRepo = parseValidRepo(submission.challenge.repo);
    if (!parsedRepo) {
      return { outcome: 'error', failureReason: 'invalid_submission' };
    }

    let runner;
    try {
      runner = deps.registry.get(submission.challenge.runnerType);
    } catch (err: unknown) {
      if (err instanceof RunnerNotFoundError) {
        return { outcome: 'error', failureReason: 'unknown_runner' };
      }
      throw err;
    }

    const { realRoot, workspaceDir } = createRunWorkspaceDir(deps.sandboxRoot, runId);
    let extracted: ExtractedSubmissionWorkspace | null = null;

    try {
      let installationId: number;
      try {
        installationId = await deps.github.getRepositoryInstallationId(
          parsedRepo.owner,
          parsedRepo.repoName,
        );
      } catch (err: unknown) {
        if (err instanceof GitHubAuthError && err.code === 'invalid_input') {
          return { outcome: 'error', failureReason: 'invalid_submission' };
        }
        throw new TransientHandlerError('GitHub installation lookup failed');
      }

      try {
        extracted = await fetchSubmission({
          repo: submission.challenge.repo,
          commitSha: submission.commitSha,
          installationId,
          sandboxRoot: workspaceDir,
          tokenProvider: deps.github,
          logger: deps.logger,
        });
      } catch (err: unknown) {
        if (err instanceof SubmissionArchiveError) {
          return { outcome: 'failed', failureReason: 'archive_rejected' };
        }
        if (err instanceof SubmissionFetchError || err instanceof GitHubAuthError) {
          throw new TransientHandlerError('Submission download failed');
        }
        throw new TransientHandlerError('Submission download failed');
      }

      const runnerResult: RunnerResult = await runner.run({
        workspaceDir: extracted.workspaceDir,
        signal,
        logger: deps.logger,
      });

      if (signal.aborted || runnerResult.outcome === 'timed_out') {
        return { outcome: 'timed_out' };
      }

      if (runnerResult.outcome === 'error') {
        if (runnerResult.errorCode === 'sandbox_error') {
          throw new TransientHandlerError('Sandbox execution failed');
        }
        const safeCode =
          runnerResult.errorCode && ERROR_CODE_REGEX.test(runnerResult.errorCode)
            ? runnerResult.errorCode
            : 'runner_error';
        return { outcome: 'error', failureReason: safeCode };
      }

      const candidateOutput = {
        report: runnerResult.report,
        findings: runnerResult.findings,
        ...(runnerResult.server !== undefined ? { server: runnerResult.server } : {}),
      };

      const validated = RunnerOutputSchema.safeParse(candidateOutput);
      if (!validated.success) {
        return { outcome: 'error', failureReason: 'invalid_report' };
      }

      const serializedBytes = Buffer.byteLength(JSON.stringify(validated.data), 'utf8');
      if (serializedBytes > MAX_RUNNER_OUTPUT_BYTES) {
        return { outcome: 'error', failureReason: 'invalid_report' };
      }

      await deps.db.gradingRun.update({
        where: { id: runId },
        data: {
          runnerOutput: validated.data,
        },
      });

      const summary = validated.data.report ? summarizeReport(validated.data.report) : null;
      deps.logger.info(
        {
          submissionId,
          runId,
          runner: runner.id,
          testsTotal: summary?.total ?? 0,
          testsPassed: summary?.passed ?? 0,
          findingsCount: validated.data.findings.length,
        },
        'Stored runner output for grading run',
      );

      return { outcome: 'completed' };
    } finally {
      try {
        extracted?.cleanup();
      } catch {
        // Best-effort inner cleanup; workspaceDir is removed below.
      }
      removeRunWorkspace(workspaceDir, realRoot);
    }
  };
}
