import { randomBytes } from 'node:crypto';
import { lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { type PrismaClient } from '@grader/db';
import { GitHubAuthError, type InstallationTokenProvider } from '@grader/github';
import {
  RunnerNotFoundError,
  validateRunnerOutputForStorage,
  type QualityResult,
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
import {
  ScoringConfigError,
  classifyRunnerResult,
  resolveScoringConfig,
  scoreResultSchema,
  scoreRun,
  type ScoringConfig,
} from '@grader/scoring';
import type { SubmissionFingerprintProfile } from '@grader/shared';
import { generateFingerprints, isSupportedSourcePath, type SourceFile } from '@grader/similarity';
import { summarizeFlakyAttempts } from './flaky-retry.js';
import { withGitHubRetry } from './github-retry.js';
import { TransientHandlerError, type HandlerResult, type SubmissionHandler } from './handler.js';
import {
  DEFAULT_MAX_REPO_SIZE_KB,
  RepoTooLargeError,
  checkRepositorySize,
  type CheckRepositorySizeOptions,
  type CheckRepositorySizeResult,
} from './repo-size-guard.js';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const COMMIT_SHA_REGEX = /^[0-9a-f]{40}$/;
const REPO_FULL_NAME_REGEX = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
const ERROR_CODE_REGEX = /^[a-z0-9_]{1,40}$/;
const FLAKY_CODES = new Set(['timeout', 'connection_error', 'no_server', 'budget_exceeded']);
const MAX_SIMILARITY_FILES = 500;
const MAX_SIMILARITY_FILE_BYTES = 512 * 1024;
const SKIPPED_WORKSPACE_DIRS = new Set([
  'node_modules',
  'dist',
  'build',
  'coverage',
  '.git',
  '.next',
]);

function collectWorkspaceSourceFiles(workspaceDir: string): SourceFile[] {
  const files: SourceFile[] = [];

  function walk(currentDir: string): void {
    if (files.length >= MAX_SIMILARITY_FILES) {
      return;
    }

    const entries = readdirSync(currentDir, { withFileTypes: true });
    for (const entry of entries) {
      if (files.length >= MAX_SIMILARITY_FILES) {
        break;
      }
      if (entry.isSymbolicLink()) {
        continue;
      }

      const fullPath = join(currentDir, entry.name);
      if (entry.isDirectory()) {
        if (SKIPPED_WORKSPACE_DIRS.has(entry.name)) {
          continue;
        }
        walk(fullPath);
        continue;
      }

      if (!entry.isFile()) {
        continue;
      }

      const relPath = relative(workspaceDir, fullPath).split(sep).join('/');
      if (!isSupportedSourcePath(relPath)) {
        continue;
      }

      const stats = lstatSync(fullPath);
      if (stats.size > MAX_SIMILARITY_FILE_BYTES) {
        continue;
      }

      files.push({
        path: relPath,
        content: readFileSync(fullPath, 'utf8'),
      });
    }
  }

  walk(workspaceDir);
  return files;
}

export interface RunnerHandlerLogger {
  info(obj: Record<string, unknown>, msg?: string): void;
  warn(obj: Record<string, unknown>, msg?: string): void;
  error(obj: Record<string, unknown>, msg?: string): void;
}

export type SubmissionFetcher = (
  options: FetchAndExtractSubmissionOptions,
) => Promise<ExtractedSubmissionWorkspace>;

export type RepoSizeChecker = (
  options: CheckRepositorySizeOptions,
) => Promise<CheckRepositorySizeResult>;

export interface CreateRunnerHandlerDeps {
  db: PrismaClient;
  registry: RunnerRegistry;
  github: InstallationTokenProvider;
  sandboxRoot: string;
  logger: RunnerHandlerLogger;
  fetchAndExtractSubmission?: SubmissionFetcher;
  checkRepositorySize?: RepoSizeChecker;
  maxRepoSizeKb?: number;
  maxGithubRetries?: number;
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

function buildDegradedQualityResult(): QualityResult {
  return {
    lint: {
      errorCount: 0,
      warningCount: 0,
      findings: ['Static quality analysis failed'],
    },
    complexity: {
      maxComplexity: 0,
      averageComplexity: 0,
      highComplexityFiles: [],
    },
    hygiene: {
      hasNodeModules: false,
      hasEnvFile: false,
      potentialSecretsCount: 0,
      findings: [],
    },
    documentation: {
      hasReadme: false,
      hasSetupInstructions: false,
      findings: ['Static quality analysis failed'],
    },
  };
}

function extractRawScoringConfig(challengeConfig: unknown): unknown {
  if (
    typeof challengeConfig !== 'object' ||
    challengeConfig === null ||
    Array.isArray(challengeConfig)
  ) {
    return undefined;
  }
  return (challengeConfig as Record<string, unknown>).scoring;
}

function shouldRetryFlaky(result: RunnerResult): boolean {
  if (result.report === null || !classifyRunnerResult(result).scorable) {
    return false;
  }
  return result.report.tests.some(
    (test) =>
      (test.status === 'failed' || test.status === 'error') &&
      test.code !== undefined &&
      FLAKY_CODES.has(test.code),
  );
}

function selectAttemptIndex(attempts: readonly RunnerResult[], config: ScoringConfig): number {
  if (attempts.length < 2) {
    return 0;
  }

  const firstScore =
    scoreRun({ report: attempts[0].report, findings: attempts[0].findings }, config).categories
      .functional.score ?? 0;

  if (!classifyRunnerResult(attempts[1]).scorable) {
    return 0;
  }

  const secondScore =
    scoreRun({ report: attempts[1].report, findings: attempts[1].findings }, config).categories
      .functional.score ?? 0;

  return secondScore > firstScore ? 1 : 0;
}

/**
 * Create the production SubmissionHandler that fetches candidate code, runs it in the
 * selected ChallengeRunner (re-running once on transient test failure codes), scores the
 * selected attempt, and stores validated V2 runner_output on the GradingRun.
 */
export function createRunnerHandler(deps: CreateRunnerHandlerDeps): SubmissionHandler {
  const fetchSubmission = deps.fetchAndExtractSubmission ?? fetchAndExtractSubmission;
  const repoSizeChecker =
    deps.checkRepositorySize ??
    (deps.fetchAndExtractSubmission === undefined ? checkRepositorySize : undefined);
  const maxRepoSizeKb = deps.maxRepoSizeKb ?? DEFAULT_MAX_REPO_SIZE_KB;
  const maxGithubRetries = deps.maxGithubRetries ?? 0;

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
            id: true,
            repo: true,
            runnerType: true,
            config: true,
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

    let scoringConfig: ScoringConfig;
    try {
      scoringConfig = resolveScoringConfig(extractRawScoringConfig(submission.challenge.config));
    } catch (err: unknown) {
      if (err instanceof ScoringConfigError) {
        deps.logger.warn(
          { challengeId: submission.challenge.id },
          'Invalid challenge scoring configuration',
        );
        return { outcome: 'error', failureReason: 'invalid_scoring_config' };
      }
      throw err;
    }

    const { realRoot, workspaceDir } = createRunWorkspaceDir(deps.sandboxRoot, runId);
    let extracted: ExtractedSubmissionWorkspace | null = null;

    try {
      let installationId: number;
      try {
        installationId = await withGitHubRetry(
          () => deps.github.getRepositoryInstallationId(parsedRepo.owner, parsedRepo.repoName),
          {
            maxRetries: maxGithubRetries,
            logger: deps.logger,
            operation: 'getRepositoryInstallationId',
          },
        );
      } catch (err: unknown) {
        if (err instanceof GitHubAuthError && err.code === 'invalid_input') {
          return { outcome: 'error', failureReason: 'invalid_submission' };
        }
        throw new TransientHandlerError('GitHub installation lookup failed');
      }

      if (repoSizeChecker !== undefined) {
        try {
          await repoSizeChecker({
            owner: parsedRepo.owner,
            repoName: parsedRepo.repoName,
            installationId,
            tokenProvider: deps.github,
            maxRepoSizeKb,
            maxRetries: maxGithubRetries,
            logger: deps.logger,
          });
        } catch (err: unknown) {
          if (err instanceof RepoTooLargeError) {
            deps.logger.warn(
              {
                submissionId,
                runId,
                repo: submission.challenge.repo,
                sizeKb: err.sizeKb,
                maxRepoSizeKb: err.maxRepoSizeKb,
                failureReason: 'repo_too_large',
              },
              'Rejected submission exceeding repository size limit',
            );
            return { outcome: 'failed', failureReason: 'repo_too_large' };
          }
          if (err instanceof GitHubAuthError && err.code === 'invalid_input') {
            return { outcome: 'error', failureReason: 'invalid_submission' };
          }
          throw new TransientHandlerError('Repository size check failed');
        }
      }

      try {
        extracted = await withGitHubRetry(
          () =>
            fetchSubmission({
              repo: submission.challenge.repo,
              commitSha: submission.commitSha,
              installationId,
              sandboxRoot: workspaceDir,
              tokenProvider: deps.github,
              logger: deps.logger,
            }),
          {
            maxRetries: maxGithubRetries,
            logger: deps.logger,
            operation: 'fetchSubmission',
          },
        );
      } catch (err: unknown) {
        if (err instanceof SubmissionArchiveError) {
          return { outcome: 'failed', failureReason: 'archive_rejected' };
        }
        if (err instanceof SubmissionFetchError || err instanceof GitHubAuthError) {
          throw new TransientHandlerError('Submission download failed');
        }
        throw new TransientHandlerError('Submission download failed');
      }

      const firstResult = await runner.run({
        workspaceDir: extracted.workspaceDir,
        signal,
        logger: deps.logger,
      });

      if (signal.aborted) {
        return { outcome: 'timed_out' };
      }

      if (firstResult.outcome === 'error' && firstResult.errorCode === 'sandbox_error') {
        throw new TransientHandlerError('Sandbox execution failed');
      }

      const attempts: RunnerResult[] = [firstResult];

      if (shouldRetryFlaky(firstResult)) {
        const secondResult = await runner.run({
          workspaceDir: extracted.workspaceDir,
          signal,
          logger: deps.logger,
        });

        if (signal.aborted) {
          return { outcome: 'timed_out' };
        }

        if (secondResult.outcome === 'error' && secondResult.errorCode === 'sandbox_error') {
          throw new TransientHandlerError('Sandbox execution failed');
        }

        attempts.push(secondResult);
      }

      const selectedAttempt = selectAttemptIndex(attempts, scoringConfig);
      const selected = attempts[selectedAttempt];

      if (selected.outcome === 'error') {
        const failureReason =
          selected.errorCode && ERROR_CODE_REGEX.test(selected.errorCode)
            ? selected.errorCode
            : 'unscorable_runner_error';
        return { outcome: 'error', failureReason };
      }

      if (selected.outcome === 'timed_out') {
        return { outcome: 'timed_out', failureReason: 'unscorable_runner_timeout' };
      }

      const candidateV2 = {
        schemaVersion: 2 as const,
        attempts: attempts.map((attempt) => ({
          report: attempt.report,
          findings: attempt.findings,
          ...(attempt.server !== undefined ? { server: attempt.server } : {}),
          outcome: attempt.outcome,
        })),
        selectedAttempt,
      };

      const validated = validateRunnerOutputForStorage(candidateV2);
      if (!validated.ok) {
        return { outcome: 'error', failureReason: validated.reason };
      }

      await deps.db.gradingRun.update({
        where: { id: runId },
        data: {
          runnerOutput: validated.data,
        },
      });

      const classification = classifyRunnerResult(selected);
      if (!classification.scorable) {
        const outcome =
          classification.reason === 'harness_timeout' || classification.reason === 'runner_timeout'
            ? 'timed_out'
            : 'error';
        return { outcome, failureReason: `unscorable_${classification.reason}` };
      }

      let qualityResult: QualityResult | undefined;
      if (typeof runner.analyze === 'function') {
        try {
          qualityResult = await runner.analyze({
            workspaceDir: extracted.workspaceDir,
            signal,
            logger: deps.logger,
          });
        } catch (err: unknown) {
          deps.logger.error(
            {
              submissionId,
              runId,
              runner: runner.id,
              error: err instanceof Error ? err.message : 'unknown',
            },
            'Static quality analysis failed; recording degraded quality result',
          );
          qualityResult = buildDegradedQualityResult();
        }
      }

      const scoreResult = scoreResultSchema.parse(
        scoreRun(
          {
            report: selected.report,
            findings: selected.findings,
            ...(qualityResult !== undefined ? { quality: qualityResult } : {}),
          },
          scoringConfig,
        ),
      );

      let fingerprints: SubmissionFingerprintProfile | undefined;
      try {
        const sourceFiles = collectWorkspaceSourceFiles(extracted.workspaceDir);
        fingerprints = generateFingerprints(sourceFiles);
      } catch (err: unknown) {
        deps.logger.error(
          {
            submissionId,
            runId,
            runner: runner.id,
            errorType: err instanceof Error ? err.name : 'Error',
          },
          'Similarity fingerprint generation failed; continuing without fingerprints',
        );
      }

      deps.logger.info(
        {
          submissionId,
          runId,
          runner: runner.id,
          attempts: attempts.length,
          selectedAttempt,
          testsTotal: scoreResult.tests.total,
          testsPassed: scoreResult.tests.passed,
          findingsCount: selected.findings.length,
          scoreTotal: scoreResult.total,
        },
        'Stored and scored runner output for grading run',
      );

      const flakySummary = summarizeFlakyAttempts(attempts);

      return {
        outcome: 'completed',
        scored: {
          result: scoreResult,
          ...(fingerprints !== undefined ? { fingerprints } : {}),
          ...(process.env.GEMINI_API_KEY
            ? {
                explain: {
                  checks: (selected.report?.tests ?? []).filter(
                    (t) => t.status !== 'passed' && t.status !== 'skipped',
                  ),
                  files: collectWorkspaceSourceFiles(extracted.workspaceDir),
                },
              }
            : {}),
          quality:
            qualityResult !== undefined
              ? {
                  lint: qualityResult.lint,
                  complexity: qualityResult.complexity,
                  hygiene: qualityResult.hygiene,
                  documentation: qualityResult.documentation,
                  findings: selected.findings,
                  server: selected.server ?? null,
                  attempts: attempts.length,
                  selectedAttempt,
                  ...(flakySummary !== undefined
                    ? {
                        flakyDetected: flakySummary.flakyDetected,
                        retryAttempt: flakySummary,
                      }
                    : {}),
                }
              : {
                  findings: selected.findings,
                  server: selected.server ?? null,
                  attempts: attempts.length,
                  selectedAttempt,
                  ...(flakySummary !== undefined
                    ? {
                        flakyDetected: flakySummary.flakyDetected,
                        retryAttempt: flakySummary,
                      }
                    : {}),
                },
        },
      };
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
