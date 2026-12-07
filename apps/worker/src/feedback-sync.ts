import { Prisma, type PrismaClient } from '@grader/db';
import {
  STATUS_CONTEXT,
  renderFeedback,
  resolveFeedbackConfig,
  type FeedbackConfig,
  type FeedbackInput,
  type FeedbackPhase,
  type FlakyRetryFeedbackInfo,
} from '@grader/feedback';
import {
  GithubApiError,
  type CreateCommitStatusInput,
  type CreateIssueCommentInput,
  type IssueCommentResult,
  type UpdateIssueCommentInput,
} from '@grader/github';
import { scoreResultSchema, type ScoreResult } from '@grader/scoring';
import { withGitHubRetry } from './github-retry.js';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const OWNER_PATTERN = /^[A-Za-z0-9-]{1,39}$/;
const REPO_PATTERN = /^[A-Za-z0-9_.-]{1,100}$/;
const SHA_PATTERN = /^[0-9a-f]{40}$/;

export interface GithubFeedbackClient {
  createCommitStatus(input: CreateCommitStatusInput): Promise<void>;
  createIssueComment(input: CreateIssueCommentInput): Promise<IssueCommentResult>;
  updateIssueComment(input: UpdateIssueCommentInput): Promise<IssueCommentResult>;
}

export interface SyncFeedbackLogger {
  info(obj: Record<string, unknown>, msg?: string): void;
  warn(obj: Record<string, unknown>, msg?: string): void;
  error(obj: Record<string, unknown>, msg?: string): void;
}

export interface SyncFeedbackDeps {
  db: PrismaClient;
  github: GithubFeedbackClient;
  logger: SyncFeedbackLogger;
  enabled?: boolean;
  maxGithubRetries?: number;
}

export type SyncFeedbackOutcome = 'posted' | 'unchanged' | 'skipped';

// Serialize comment mutations per (challengeId, prNumber) within a process so concurrent syncs
// do not create duplicate GitHub comments before hitting the DB unique constraint.
const prCommentLocks = new Map<string, Promise<void>>();

async function withPrCommentLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const previous = prCommentLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = previous.then(() => current);
  prCommentLocks.set(key, chained);

  await previous;
  try {
    return await fn();
  } finally {
    release();
    if (prCommentLocks.get(key) === chained) {
      prCommentLocks.delete(key);
    }
  }
}

function parseRepoSlug(repoSlug: string): { owner: string; repo: string } | null {
  const parts = repoSlug.split('/');
  if (parts.length !== 2) {
    return null;
  }
  const [owner, repo] = parts;
  if (
    owner === undefined ||
    repo === undefined ||
    !OWNER_PATTERN.test(owner) ||
    !REPO_PATTERN.test(repo) ||
    repo === '.' ||
    repo === '..'
  ) {
    return null;
  }
  return { owner, repo };
}

function isUniqueConstraintError(err: unknown): boolean {
  return err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002';
}

function isFinalStatusState(state: string): boolean {
  return state === 'success' || state === 'error';
}

function extractFlakyRetry(quality: unknown): FlakyRetryFeedbackInfo | undefined {
  if (typeof quality !== 'object' || quality === null || Array.isArray(quality)) {
    return undefined;
  }
  const retryAttempt = (quality as { retryAttempt?: unknown }).retryAttempt;
  if (typeof retryAttempt !== 'object' || retryAttempt === null || Array.isArray(retryAttempt)) {
    return undefined;
  }
  const r = retryAttempt as Record<string, unknown>;
  if (
    typeof r.flakyDetected === 'boolean' &&
    typeof r.initialPassed === 'number' &&
    typeof r.initialTotal === 'number' &&
    typeof r.retryPassed === 'number' &&
    typeof r.retryTotal === 'number'
  ) {
    return {
      flakyDetected: r.flakyDetected,
      initialPassed: r.initialPassed,
      initialTotal: r.initialTotal,
      retryPassed: r.retryPassed,
      retryTotal: r.retryTotal,
    };
  }
  return undefined;
}

function mapSubmissionToPhase(
  submissionStatus: string,
  scoreBreakdown: unknown,
  logger: SyncFeedbackLogger,
  submissionId: string,
  challengeId: string,
): { phase: FeedbackPhase; score?: ScoreResult } | null {
  if (submissionStatus === 'queued') {
    return null;
  }
  if (submissionStatus === 'running') {
    return { phase: 'running' };
  }
  if (submissionStatus === 'completed') {
    if (scoreBreakdown !== undefined && scoreBreakdown !== null) {
      const parsed = scoreResultSchema.safeParse(scoreBreakdown);
      if (parsed.success) {
        return { phase: 'completed', score: parsed.data };
      }
      logger.warn(
        { submissionId, challengeId, reason: 'invalid_score_breakdown' },
        'Stored score breakdown failed validation; rendering not_evaluated',
      );
    }
    return { phase: 'not_evaluated' };
  }
  return { phase: 'not_evaluated' };
}

/**
 * Synchronizes GitHub commit status and PR comment feedback for a submission
 * from stored database state. Idempotent and safe against out-of-order runs.
 */
export async function syncFeedback(
  deps: SyncFeedbackDeps,
  submissionId: unknown,
): Promise<SyncFeedbackOutcome> {
  if (deps.enabled === false) {
    return 'skipped';
  }

  if (typeof submissionId !== 'string' || !UUID_REGEX.test(submissionId)) {
    deps.logger.warn(
      { outcome: 'skipped', reason: 'invalid_submission_id' },
      'Skipped feedback sync for invalid submission ID',
    );
    return 'skipped';
  }

  const submission = await deps.db.submission.findUnique({
    where: { id: submissionId },
    select: {
      id: true,
      status: true,
      prNumber: true,
      commitSha: true,
      challenge: {
        select: {
          id: true,
          repo: true,
          config: true,
        },
      },
      gradingRuns: {
        orderBy: [{ startedAt: 'desc' }, { id: 'desc' }],
        take: 1,
        select: {
          failureReason: true,
          result: {
            select: {
              scoreBreakdown: true,
              quality: true,
            },
          },
        },
      },
    },
  });

  if (!submission) {
    return 'skipped';
  }

  const repoTarget = parseRepoSlug(submission.challenge.repo);
  if (
    repoTarget === null ||
    !SHA_PATTERN.test(submission.commitSha) ||
    !Number.isSafeInteger(submission.prNumber) ||
    submission.prNumber <= 0
  ) {
    deps.logger.warn(
      { submissionId: submission.id, challengeId: submission.challenge.id, outcome: 'skipped' },
      'Skipped feedback sync due to invalid repository, sha, or PR number',
    );
    return 'skipped';
  }

  let feedbackConfig: FeedbackConfig;
  try {
    const rawConfig =
      typeof submission.challenge.config === 'object' &&
      submission.challenge.config !== null &&
      !Array.isArray(submission.challenge.config)
        ? (submission.challenge.config as { feedback?: unknown }).feedback
        : undefined;
    feedbackConfig = resolveFeedbackConfig(rawConfig);
  } catch {
    deps.logger.warn(
      {
        challengeId: submission.challenge.id,
        outcome: 'skipped',
        reason: 'invalid_feedback_config',
      },
      'Skipped feedback sync due to invalid challenge feedback config',
    );
    return 'skipped';
  }

  if (feedbackConfig.mode === 'off') {
    return 'skipped';
  }

  const latestRun = submission.gradingRuns[0];
  const mappedPhase = mapSubmissionToPhase(
    submission.status,
    latestRun?.result?.scoreBreakdown,
    deps.logger,
    submission.id,
    submission.challenge.id,
  );
  if (mappedPhase === null) {
    return 'skipped';
  }

  const flakyRetry = extractFlakyRetry(latestRun?.result?.quality);
  const feedbackInput: FeedbackInput = {
    ...mappedPhase,
    ...(flakyRetry !== undefined ? { flakyRetry } : {}),
    ...(latestRun?.failureReason !== undefined && latestRun.failureReason !== null
      ? { failureReason: latestRun.failureReason }
      : {}),
  };
  const rendered = renderFeedback(feedbackInput, feedbackConfig);
  if (rendered.status === null) {
    return 'skipped';
  }
  const desiredStatus = rendered.status;

  const maxRetries = deps.maxGithubRetries ?? 0;

  let didPost = false;

  try {
    const existingStatus = await deps.db.submissionStatusRecord.findUnique({
      where: { submissionId: submission.id },
      select: { state: true },
    });

    const recordedState = existingStatus?.state;
    const statusAlreadyMatches = recordedState === desiredStatus.state;
    const blockedByMonotonicRule =
      recordedState !== undefined &&
      isFinalStatusState(recordedState) &&
      desiredStatus.state === 'pending';

    if (!statusAlreadyMatches && !blockedByMonotonicRule) {
      // Best-effort race check before calling GitHub: abort if submission status changed in the meantime.
      const freshSubmission = await deps.db.submission.findUnique({
        where: { id: submission.id },
        select: { status: true },
      });
      if (freshSubmission && freshSubmission.status === submission.status) {
        await withGitHubRetry(
          () =>
            deps.github.createCommitStatus({
              owner: repoTarget.owner,
              repo: repoTarget.repo,
              sha: submission.commitSha,
              state: desiredStatus.state,
              description: desiredStatus.description,
              context: STATUS_CONTEXT,
            }),
          { maxRetries, logger: deps.logger, operation: 'createCommitStatus' },
        );

        await deps.db.submissionStatusRecord.upsert({
          where: { submissionId: submission.id },
          create: { submissionId: submission.id, state: desiredStatus.state },
          update: { state: desiredStatus.state, postedAt: new Date() },
        });
        didPost = true;
      }
    }

    if (rendered.comment !== null) {
      const commentBody = rendered.comment;
      const newestForPr = await deps.db.submission.findFirst({
        where: {
          challengeId: submission.challenge.id,
          prNumber: submission.prNumber,
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        select: { id: true },
      });

      if (newestForPr?.id === submission.id) {
        const lockKey = `${submission.challenge.id}:${submission.prNumber}`;
        const commentPosted = await withPrCommentLock(lockKey, async () => {
          const existingComment = await deps.db.prComment.findUnique({
            where: {
              challengeId_prNumber: {
                challengeId: submission.challenge.id,
                prNumber: submission.prNumber,
              },
            },
            select: { id: true, commentId: true },
          });

          if (
            existingComment !== null &&
            statusAlreadyMatches &&
            isFinalStatusState(recordedState)
          ) {
            return false;
          }

          if (existingComment !== null) {
            try {
              await withGitHubRetry(
                () =>
                  deps.github.updateIssueComment({
                    owner: repoTarget.owner,
                    repo: repoTarget.repo,
                    commentId: Number(existingComment.commentId),
                    body: commentBody,
                  }),
                { maxRetries, logger: deps.logger, operation: 'updateIssueComment' },
              );
              await deps.db.prComment.update({
                where: { id: existingComment.id },
                data: { updatedAt: new Date() },
              });
              return true;
            } catch (err: unknown) {
              if (err instanceof GithubApiError && err.kind === 'not_found') {
                const created = await withGitHubRetry(
                  () =>
                    deps.github.createIssueComment({
                      owner: repoTarget.owner,
                      repo: repoTarget.repo,
                      issueNumber: submission.prNumber,
                      body: commentBody,
                    }),
                  { maxRetries, logger: deps.logger, operation: 'createIssueComment' },
                );
                await deps.db.prComment.update({
                  where: { id: existingComment.id },
                  data: { commentId: BigInt(created.id), updatedAt: new Date() },
                });
                return true;
              }
              throw err;
            }
          }

          const created = await withGitHubRetry(
            () =>
              deps.github.createIssueComment({
                owner: repoTarget.owner,
                repo: repoTarget.repo,
                issueNumber: submission.prNumber,
                body: commentBody,
              }),
            { maxRetries, logger: deps.logger, operation: 'createIssueComment' },
          );

          try {
            await deps.db.prComment.create({
              data: {
                challengeId: submission.challenge.id,
                prNumber: submission.prNumber,
                commentId: BigInt(created.id),
              },
            });
          } catch (err: unknown) {
            if (!isUniqueConstraintError(err)) {
              throw err;
            }
            const winner = await deps.db.prComment.findUnique({
              where: {
                challengeId_prNumber: {
                  challengeId: submission.challenge.id,
                  prNumber: submission.prNumber,
                },
              },
              select: { id: true, commentId: true },
            });
            if (winner !== null) {
              await deps.github.updateIssueComment({
                owner: repoTarget.owner,
                repo: repoTarget.repo,
                commentId: Number(winner.commentId),
                body: commentBody,
              });
              await deps.db.prComment.update({
                where: { id: winner.id },
                data: { updatedAt: new Date() },
              });
            }
          }
          return true;
        });

        if (commentPosted) {
          didPost = true;
        }
      }
    }
  } catch (err: unknown) {
    if (err instanceof GithubApiError) {
      if (err.retryable) {
        throw err;
      }
      deps.logger.error(
        {
          submissionId: submission.id,
          challengeId: submission.challenge.id,
          kind: err.kind,
          outcome: 'skipped',
        },
        'Non-retryable GitHub feedback error',
      );
      return 'skipped';
    }
    throw err;
  }

  const outcome: SyncFeedbackOutcome = didPost ? 'posted' : 'unchanged';
  deps.logger.info(
    {
      submissionId: submission.id,
      challengeId: submission.challenge.id,
      mode: feedbackConfig.mode,
      outcome,
    },
    'Synchronized PR feedback',
  );
  return outcome;
}
