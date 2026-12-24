import { Prisma, type PrismaClient } from '@grader/db';
import type { SubmissionEnqueuer } from '@grader/queue';
import { effectiveScore, scoreResultSchema } from '@grader/scoring';
import {
  CreateSubmissionAdjustmentBodySchema,
  SubmissionCompareQuerySchema,
  SubmissionListQuerySchema,
  type CategorySubScoreDto,
  type ChallengeListResponse,
  type ComparisonSideDto,
  type CreateSubmissionAdjustmentResponse,
  type GradingRunSummaryDto,
  type RawLogDto,
  type RegradeSubmissionResponse,
  type SimilarityFlagDto,
  type SortOrder,
  type SubmissionComparisonResponse,
  type SubmissionDetailResponse,
  type SubmissionListResponse,
  type SubmissionSortBy,
  type SubmissionSummaryDto,
} from '@grader/shared';
import type express from 'express';
import type { AuthLogger } from './app.js';
import type { AuthMiddleware } from './auth-middleware.js';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_ADJUSTMENTS_PER_RESULT = 50;
const MAX_RAW_LOG_CHARS = 16_384;

// Strip C0 control chars (0x00..0x1F) and DEL (0x7F) except tab (0x09) and newline (0x0A).
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS_TO_STRIP_REGEX = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g;

export interface SubmissionRegradeQueue extends SubmissionEnqueuer {
  removeSubmissionJob?(id: string): Promise<void>;
}

export interface RegisterSubmissionRoutesDeps {
  app: express.Express;
  db: PrismaClient;
  logger: AuthLogger;
  requireAuth: AuthMiddleware['requireAuth'];
  requireRole: AuthMiddleware['requireRole'];
  submissionQueue?: SubmissionRegradeQueue;
}

function getOrderByClause(sortBy: SubmissionSortBy, sortOrder: SortOrder): Prisma.Sql {
  if (sortBy === 'score_total') {
    return sortOrder === 'asc'
      ? Prisma.sql`ORDER BY latest_run.score_total ASC NULLS LAST, s.created_at DESC, s.id DESC`
      : Prisma.sql`ORDER BY latest_run.score_total DESC NULLS LAST, s.created_at DESC, s.id DESC`;
  }
  return sortOrder === 'asc'
    ? Prisma.sql`ORDER BY s.created_at ASC, s.id ASC`
    : Prisma.sql`ORDER BY s.created_at DESC, s.id DESC`;
}

function sanitizeAndTruncateLog(raw: string): { text: string; truncated: boolean } {
  const sanitized = raw.replace(CONTROL_CHARS_TO_STRIP_REGEX, '');
  if (sanitized.length <= MAX_RAW_LOG_CHARS) {
    return { text: sanitized, truncated: false };
  }
  return { text: sanitized.slice(0, MAX_RAW_LOG_CHARS), truncated: true };
}

function extractSafeRawLog(logReference: string | null, runnerOutput: unknown): RawLogDto {
  if (typeof logReference === 'string' && logReference.trim().length > 0) {
    const { text, truncated } = sanitizeAndTruncateLog(logReference);
    return {
      content: text,
      truncated,
      logReference: text,
    };
  }

  if (runnerOutput !== null && runnerOutput !== undefined) {
    const serialized =
      typeof runnerOutput === 'string' ? runnerOutput : JSON.stringify(runnerOutput, null, 2);
    const { text, truncated } = sanitizeAndTruncateLog(serialized);
    return {
      content: text,
      truncated,
      logReference: null,
    };
  }

  return {
    content: null,
    truncated: false,
    logReference: null,
  };
}

function extractCategorySubScores(
  scoreBreakdown: unknown,
): Record<string, CategorySubScoreDto> | null {
  const parsed = scoreResultSchema.safeParse(scoreBreakdown);
  if (!parsed.success) {
    return null;
  }

  const out: Record<string, CategorySubScoreDto> = {};
  for (const [name, cat] of Object.entries(parsed.data.categories)) {
    out[name] = {
      status: cat.status,
      weight: cat.weight,
      effectiveWeight: cat.effectiveWeight,
      score: cat.score,
      contribution: cat.contribution,
    };
  }
  return out;
}

function escapeIlikePattern(value: string): string {
  return value.replace(/[\\%_]/g, '\\$&');
}

/**
 * Register reviewer and admin endpoints for listing, inspecting, comparing, regrading,
 * and manually adjusting submissions.
 */
export function registerSubmissionRoutes(deps: RegisterSubmissionRoutesDeps): void {
  const { app, db, logger, requireAuth, requireRole, submissionQueue } = deps;

  app.get('/challenges', requireAuth, requireRole('admin', 'reviewer'), async (req, res) => {
    res.set('Cache-Control', 'no-store');

    const actor = req.user;
    if (!actor) {
      res.status(401).set('WWW-Authenticate', 'Bearer').json({ error: 'unauthorized' });
      return;
    }

    try {
      const challenges = await db.challenge.findMany({
        orderBy: [{ createdAt: 'desc' }, { name: 'asc' }],
        select: {
          id: true,
          name: true,
          repo: true,
          runnerType: true,
        },
      });
      const response: ChallengeListResponse = { items: challenges };
      res.status(200).json(response);
    } catch (err: unknown) {
      logger.error(
        {
          outcome: 'error',
          userId: actor.id,
          errorType: err instanceof Error ? err.name : 'Error',
        },
        'Failed to list challenges',
      );
      res.status(500).json({ error: 'internal_error' });
    }
  });

  app.get('/submissions', requireAuth, requireRole('admin', 'reviewer'), async (req, res) => {
    res.set('Cache-Control', 'no-store');

    const actor = req.user;
    if (!actor) {
      res.status(401).set('WWW-Authenticate', 'Bearer').json({ error: 'unauthorized' });
      return;
    }

    const parsed = SubmissionListQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      res.status(400).json({ error: 'invalid_request' });
      return;
    }

    const {
      challengeId,
      status,
      minScore,
      maxScore,
      search,
      github_username,
      sortBy,
      sortOrder,
      page,
      limit,
    } = parsed.data;
    const searchTerm = search ?? github_username;

    const conditions: Prisma.Sql[] = [Prisma.sql`1 = 1`];
    if (challengeId !== undefined) {
      conditions.push(Prisma.sql`s.challenge_id = ${challengeId}::uuid`);
    }
    if (status !== undefined) {
      conditions.push(Prisma.sql`s.status = ${status}::submission_status`);
    }
    if (searchTerm !== undefined) {
      const pattern = `%${escapeIlikePattern(searchTerm)}%`;
      conditions.push(Prisma.sql`c.github_username ILIKE ${pattern} ESCAPE '\'`);
    }
    if (minScore !== undefined) {
      conditions.push(Prisma.sql`latest_run.score_total >= ${minScore}`);
    }
    if (maxScore !== undefined) {
      conditions.push(Prisma.sql`latest_run.score_total <= ${maxScore}`);
    }

    const whereSql = Prisma.join(conditions, ' AND ');
    const orderBySql = getOrderByClause(sortBy, sortOrder);
    const offset = (page - 1) * limit;

    try {
      const [countRows, idRows] = await Promise.all([
        db.$queryRaw<Array<{ total: number }>>`
          SELECT COUNT(*)::int AS total
          FROM submissions s
          INNER JOIN candidates c ON c.id = s.candidate_id
          LEFT JOIN LATERAL (
            SELECT r.score_total
            FROM grading_runs gr
            LEFT JOIN results r ON r.run_id = gr.id
            WHERE gr.submission_id = s.id
            ORDER BY gr.attempt DESC, gr.id DESC
            LIMIT 1
          ) latest_run ON true
          WHERE ${whereSql}
        `,
        db.$queryRaw<Array<{ id: string }>>`
          SELECT s.id
          FROM submissions s
          INNER JOIN candidates c ON c.id = s.candidate_id
          LEFT JOIN LATERAL (
            SELECT r.score_total
            FROM grading_runs gr
            LEFT JOIN results r ON r.run_id = gr.id
            WHERE gr.submission_id = s.id
            ORDER BY gr.attempt DESC, gr.id DESC
            LIMIT 1
          ) latest_run ON true
          WHERE ${whereSql}
          ${orderBySql}
          LIMIT ${limit}
          OFFSET ${offset}
        `,
      ]);

      const total = countRows[0]?.total ?? 0;
      const totalPages = total === 0 ? 0 : Math.ceil(total / limit);

      if (idRows.length === 0) {
        const emptyResponse: SubmissionListResponse = {
          items: [],
          total,
          page,
          limit,
          totalPages,
        };
        res.status(200).json(emptyResponse);
        return;
      }

      const orderedIds = idRows.map((row) => row.id);
      const submissions = await db.submission.findMany({
        where: { id: { in: orderedIds } },
        select: {
          id: true,
          challengeId: true,
          candidateId: true,
          prNumber: true,
          commitSha: true,
          status: true,
          createdAt: true,
          challenge: {
            select: { id: true, name: true, repo: true },
          },
          candidate: {
            select: { id: true, githubUsername: true, displayName: true },
          },
          gradingRuns: {
            orderBy: [{ attempt: 'desc' }, { id: 'desc' }],
            take: 1,
            select: {
              id: true,
              status: true,
              attempt: true,
              startedAt: true,
              finishedAt: true,
              failureReason: true,
              result: {
                select: {
                  scoreTotal: true,
                  scoreAdjustments: {
                    select: { delta: true },
                  },
                },
              },
            },
          },
          _count: {
            select: {
              similarityFlagsA: true,
              similarityFlagsB: true,
            },
          },
        },
      });

      const byId = new Map(submissions.map((sub) => [sub.id, sub]));
      const items: SubmissionSummaryDto[] = [];
      for (const id of orderedIds) {
        const sub = byId.get(id);
        if (!sub) {
          continue;
        }
        const latest = sub.gradingRuns[0] ?? null;
        const automatedScore = latest?.result ? Number(latest.result.scoreTotal) : null;
        const deltas = latest?.result?.scoreAdjustments.map((adj) => Number(adj.delta)) ?? [];
        const computedEffective =
          automatedScore !== null ? effectiveScore(automatedScore, deltas) : null;
        items.push({
          id: sub.id,
          challengeId: sub.challengeId,
          candidateId: sub.candidateId,
          prNumber: sub.prNumber,
          commitSha: sub.commitSha,
          status: sub.status,
          createdAt: sub.createdAt.toISOString(),
          challenge: sub.challenge,
          candidate: sub.candidate,
          latestRun: latest
            ? {
                id: latest.id,
                status: latest.status,
                attempt: latest.attempt,
                startedAt: latest.startedAt ? latest.startedAt.toISOString() : null,
                finishedAt: latest.finishedAt ? latest.finishedAt.toISOString() : null,
                failureReason: latest.failureReason,
              }
            : null,
          scoreTotal: automatedScore,
          effectiveScore: computedEffective,
          similarityFlagCount: sub._count.similarityFlagsA + sub._count.similarityFlagsB,
        });
      }

      const response: SubmissionListResponse = {
        items,
        total,
        page,
        limit,
        totalPages,
      };
      res.status(200).json(response);
    } catch (err: unknown) {
      logger.error(
        {
          outcome: 'error',
          userId: actor.id,
          errorType: err instanceof Error ? err.name : 'Error',
        },
        'Failed to list submissions',
      );
      res.status(500).json({ error: 'internal_error' });
    }
  });

  // Registered before /submissions/:id so "compare" is never matched as :id.
  app.get(
    '/submissions/compare',
    requireAuth,
    requireRole('admin', 'reviewer'),
    async (req, res) => {
      res.set('Cache-Control', 'no-store');

      const actor = req.user;
      if (!actor) {
        res.status(401).set('WWW-Authenticate', 'Bearer').json({ error: 'unauthorized' });
        return;
      }

      const parsed = SubmissionCompareQuerySchema.safeParse(req.query);
      if (!parsed.success) {
        res.status(400).json({ error: 'invalid_request' });
        return;
      }

      const { a, b } = parsed.data;

      try {
        const selectSide = {
          id: true,
          challengeId: true,
          prNumber: true,
          commitSha: true,
          status: true,
          createdAt: true,
          challenge: {
            select: { id: true, name: true, repo: true, runnerType: true },
          },
          candidate: {
            select: { id: true, githubUsername: true, displayName: true },
          },
          gradingRuns: {
            orderBy: [{ attempt: 'desc' as const }, { id: 'desc' as const }],
            where: { result: { isNot: null } },
            take: 1,
            select: {
              result: {
                select: {
                  id: true,
                  runId: true,
                  testsPassed: true,
                  testsTotal: true,
                  scoreTotal: true,
                  scoreBreakdown: true,
                  scoreAdjustments: {
                    select: { delta: true },
                  },
                },
              },
            },
          },
        };

        const [subA, subB, similarityFlag] = await Promise.all([
          db.submission.findUnique({ where: { id: a }, select: selectSide }),
          db.submission.findUnique({ where: { id: b }, select: selectSide }),
          db.similarityFlag.findFirst({
            where: {
              OR: [
                { submissionAId: a, submissionBId: b },
                { submissionAId: b, submissionBId: a },
              ],
            },
            select: {
              id: true,
              submissionAId: true,
              submissionBId: true,
              similarity: true,
              details: true,
              reviewed: true,
            },
          }),
        ]);

        if (!subA || !subB) {
          res.status(404).json({ error: 'not_found' });
          return;
        }

        if (subA.challengeId !== subB.challengeId) {
          res.status(400).json({ error: 'challenge_mismatch' });
          return;
        }

        const toComparisonSide = (sub: typeof subA): ComparisonSideDto => {
          const latestResult = sub.gradingRuns[0]?.result ?? null;
          if (!latestResult) {
            return {
              submissionId: sub.id,
              prNumber: sub.prNumber,
              commitSha: sub.commitSha,
              status: sub.status,
              createdAt: sub.createdAt.toISOString(),
              candidate: sub.candidate,
              latestResult: null,
            };
          }

          const automatedScore = Number(latestResult.scoreTotal);
          const deltas = latestResult.scoreAdjustments.map((adj) => Number(adj.delta));
          return {
            submissionId: sub.id,
            prNumber: sub.prNumber,
            commitSha: sub.commitSha,
            status: sub.status,
            createdAt: sub.createdAt.toISOString(),
            candidate: sub.candidate,
            latestResult: {
              id: latestResult.id,
              runId: latestResult.runId,
              testsPassed: latestResult.testsPassed,
              testsTotal: latestResult.testsTotal,
              automatedScore,
              effectiveScore: effectiveScore(automatedScore, deltas),
              categories: extractCategorySubScores(latestResult.scoreBreakdown),
              scoreBreakdown: latestResult.scoreBreakdown,
            },
          };
        };

        const response: SubmissionComparisonResponse = {
          challenge: subA.challenge,
          a: toComparisonSide(subA),
          b: toComparisonSide(subB),
          similarityFlag: similarityFlag
            ? {
                id: similarityFlag.id,
                submissionAId: similarityFlag.submissionAId,
                submissionBId: similarityFlag.submissionBId,
                similarity: Number(similarityFlag.similarity),
                details: similarityFlag.details,
                reviewed: similarityFlag.reviewed,
              }
            : null,
        };

        res.status(200).json(response);
      } catch (err: unknown) {
        logger.error(
          {
            outcome: 'error',
            userId: actor.id,
            errorType: err instanceof Error ? err.name : 'Error',
          },
          'Failed to compare submissions',
        );
        res.status(500).json({ error: 'internal_error' });
      }
    },
  );

  app.get('/submissions/:id', requireAuth, requireRole('admin', 'reviewer'), async (req, res) => {
    res.set('Cache-Control', 'no-store');

    const actor = req.user;
    if (!actor) {
      res.status(401).set('WWW-Authenticate', 'Bearer').json({ error: 'unauthorized' });
      return;
    }

    const rawId = req.params.id;
    const submissionId = typeof rawId === 'string' ? rawId : '';
    if (!UUID_REGEX.test(submissionId)) {
      res.status(400).json({ error: 'invalid_request' });
      return;
    }

    try {
      const submission = await db.submission.findUnique({
        where: { id: submissionId },
        select: {
          id: true,
          challengeId: true,
          candidateId: true,
          prNumber: true,
          commitSha: true,
          status: true,
          createdAt: true,
          challenge: {
            select: { id: true, name: true, repo: true, runnerType: true },
          },
          candidate: {
            select: { id: true, githubUsername: true, displayName: true },
          },
          gradingRuns: {
            orderBy: [{ attempt: 'desc' }, { id: 'desc' }],
            select: {
              id: true,
              status: true,
              attempt: true,
              startedAt: true,
              finishedAt: true,
              failureReason: true,
              runnerOutput: true,
              result: {
                select: {
                  id: true,
                  runId: true,
                  testsPassed: true,
                  testsTotal: true,
                  quality: true,
                  scoreTotal: true,
                  scoreBreakdown: true,
                  explanations: true,
                  logReference: true,
                  scoreAdjustments: {
                    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
                    select: {
                      id: true,
                      delta: true,
                      note: true,
                      userId: true,
                      createdAt: true,
                    },
                  },
                },
              },
            },
          },
          similarityFlagsA: {
            select: {
              id: true,
              submissionAId: true,
              submissionBId: true,
              similarity: true,
              details: true,
              reviewed: true,
              submissionB: {
                select: {
                  id: true,
                  prNumber: true,
                  candidate: { select: { githubUsername: true } },
                },
              },
            },
          },
          similarityFlagsB: {
            select: {
              id: true,
              submissionAId: true,
              submissionBId: true,
              similarity: true,
              details: true,
              reviewed: true,
              submissionA: {
                select: {
                  id: true,
                  prNumber: true,
                  candidate: { select: { githubUsername: true } },
                },
              },
            },
          },
        },
      });

      if (!submission) {
        res.status(404).json({ error: 'not_found' });
        return;
      }

      const gradingRuns: GradingRunSummaryDto[] = submission.gradingRuns.map((run) => ({
        id: run.id,
        status: run.status,
        attempt: run.attempt,
        startedAt: run.startedAt ? run.startedAt.toISOString() : null,
        finishedAt: run.finishedAt ? run.finishedAt.toISOString() : null,
        failureReason: run.failureReason,
      }));

      const latestRunWithResult = submission.gradingRuns.find((run) => run.result !== null) ?? null;
      const rawLatestResult = latestRunWithResult?.result ?? null;

      let latestResult: SubmissionDetailResponse['latestResult'] = null;
      if (rawLatestResult && latestRunWithResult) {
        const automatedScore = Number(rawLatestResult.scoreTotal);
        const deltas = rawLatestResult.scoreAdjustments.map((adj) => Number(adj.delta));
        latestResult = {
          id: rawLatestResult.id,
          runId: rawLatestResult.runId,
          testsPassed: rawLatestResult.testsPassed,
          testsTotal: rawLatestResult.testsTotal,
          quality: rawLatestResult.quality,
          scoreTotal: automatedScore,
          effectiveScore: effectiveScore(automatedScore, deltas),
          scoreBreakdown: rawLatestResult.scoreBreakdown,
          rawLog: extractSafeRawLog(rawLatestResult.logReference, latestRunWithResult.runnerOutput),
          adjustments: rawLatestResult.scoreAdjustments.map((adj) => ({
            id: adj.id,
            delta: Number(adj.delta),
            note: adj.note,
            reviewerId: adj.userId,
            createdAt: adj.createdAt.toISOString(),
          })),
        };
      }

      const similarityFlags: SimilarityFlagDto[] = [
        ...submission.similarityFlagsA.map((flag) => ({
          id: flag.id,
          submissionAId: flag.submissionAId,
          submissionBId: flag.submissionBId,
          otherSubmissionId: flag.submissionB.id,
          otherCandidateUsername: flag.submissionB.candidate.githubUsername,
          otherPrNumber: flag.submissionB.prNumber,
          similarity: Number(flag.similarity),
          details: flag.details,
          reviewed: flag.reviewed,
        })),
        ...submission.similarityFlagsB.map((flag) => ({
          id: flag.id,
          submissionAId: flag.submissionAId,
          submissionBId: flag.submissionBId,
          otherSubmissionId: flag.submissionA.id,
          otherCandidateUsername: flag.submissionA.candidate.githubUsername,
          otherPrNumber: flag.submissionA.prNumber,
          similarity: Number(flag.similarity),
          details: flag.details,
          reviewed: flag.reviewed,
        })),
      ];

      const response: SubmissionDetailResponse = {
        id: submission.id,
        challengeId: submission.challengeId,
        candidateId: submission.candidateId,
        prNumber: submission.prNumber,
        commitSha: submission.commitSha,
        status: submission.status,
        createdAt: submission.createdAt.toISOString(),
        challenge: submission.challenge,
        candidate: submission.candidate,
        gradingRuns,
        latestResult,
        similarityFlags,
        // Written only by the worker, after validation.
        ...(Array.isArray(rawLatestResult?.explanations)
          ? {
              explanations:
                rawLatestResult.explanations as unknown as SubmissionDetailResponse['explanations'],
            }
          : {}),
      };

      res.status(200).json(response);
    } catch (err: unknown) {
      logger.error(
        {
          outcome: 'error',
          submissionId,
          userId: actor.id,
          errorType: err instanceof Error ? err.name : 'Error',
        },
        'Failed to fetch submission detail',
      );
      res.status(500).json({ error: 'internal_error' });
    }
  });

  app.post(
    '/submissions/:id/regrade',
    requireAuth,
    requireRole('admin', 'reviewer'),
    async (req, res) => {
      res.set('Cache-Control', 'no-store');

      const actor = req.user;
      if (!actor) {
        res.status(401).set('WWW-Authenticate', 'Bearer').json({ error: 'unauthorized' });
        return;
      }

      const rawId = req.params.id;
      const submissionId = typeof rawId === 'string' ? rawId : '';
      if (!UUID_REGEX.test(submissionId)) {
        res.status(400).json({ error: 'invalid_request' });
        return;
      }

      if (!submissionQueue) {
        logger.error(
          { outcome: 'error', submissionId, userId: actor.id },
          'Submission queue is not configured for regrade',
        );
        res.status(500).json({ error: 'internal_error' });
        return;
      }

      try {
        const txResult = await db.$transaction(async (tx) => {
          const lockedRows = await tx.$queryRaw<Array<{ id: string; status: string }>>`
            SELECT id, status::text AS status FROM submissions WHERE id = ${submissionId}::uuid FOR UPDATE
          `;

          if (lockedRows.length === 0) {
            return { kind: 'not_found' as const };
          }

          const currentStatus = lockedRows[0].status;
          if (currentStatus === 'queued' || currentStatus === 'running') {
            return { kind: 'already_in_progress' as const };
          }

          const activeRun = await tx.gradingRun.findFirst({
            where: {
              submissionId,
              status: { in: ['queued', 'running'] },
            },
            select: { id: true },
          });
          if (activeRun !== null) {
            return { kind: 'already_in_progress' as const };
          }

          const attemptAgg = await tx.gradingRun.aggregate({
            where: { submissionId },
            _max: { attempt: true },
          });
          const nextAttempt = (attemptAgg._max.attempt ?? 0) + 1;

          const newRun = await tx.gradingRun.create({
            data: {
              submissionId,
              status: 'queued',
              attempt: nextAttempt,
            },
          });

          await tx.submission.update({
            where: { id: submissionId },
            data: { status: 'queued' },
          });

          await tx.auditLog.create({
            data: {
              userId: actor.id,
              action: 'submission.regrade',
              target: submissionId,
            },
          });

          if (submissionQueue.removeSubmissionJob) {
            await submissionQueue.removeSubmissionJob(submissionId);
          }
          await submissionQueue.enqueue(submissionId);

          const payload: RegradeSubmissionResponse = {
            submissionId,
            runId: newRun.id,
            attempt: newRun.attempt,
            status: 'queued',
          };
          return { kind: 'accepted' as const, payload };
        });

        if (txResult.kind === 'not_found') {
          res.status(404).json({ error: 'not_found' });
          return;
        }

        if (txResult.kind === 'already_in_progress') {
          res.status(409).json({ error: 'already_in_progress' });
          return;
        }

        logger.info(
          {
            outcome: 'regrade_accepted',
            submissionId,
            runId: txResult.payload.runId,
            attempt: txResult.payload.attempt,
            userId: actor.id,
          },
          'Submission regrade enqueued',
        );
        res.status(202).json(txResult.payload);
      } catch (err: unknown) {
        logger.error(
          {
            outcome: 'error',
            submissionId,
            userId: actor.id,
            errorType: err instanceof Error ? err.name : 'Error',
          },
          'Failed to regrade submission',
        );
        res.status(500).json({ error: 'internal_error' });
      }
    },
  );

  app.post(
    '/submissions/:id/adjustment',
    requireAuth,
    requireRole('admin', 'reviewer'),
    async (req, res) => {
      res.set('Cache-Control', 'no-store');

      const actor = req.user;
      if (!actor) {
        res.status(401).set('WWW-Authenticate', 'Bearer').json({ error: 'unauthorized' });
        return;
      }

      const rawId = req.params.id;
      const submissionId = typeof rawId === 'string' ? rawId : '';
      if (!UUID_REGEX.test(submissionId)) {
        res.status(400).json({ error: 'invalid_request' });
        return;
      }

      const parsedBody = CreateSubmissionAdjustmentBodySchema.safeParse(req.body);
      if (!parsedBody.success) {
        res.status(400).json({ error: 'invalid_request' });
        return;
      }

      const { delta, note } = parsedBody.data;

      try {
        const txResult = await db.$transaction(async (tx) => {
          const lockedSub = await tx.$queryRaw<Array<{ id: string }>>`
            SELECT id FROM submissions WHERE id = ${submissionId}::uuid FOR UPDATE
          `;

          if (lockedSub.length === 0) {
            return { kind: 'not_found' as const };
          }

          const latestRunWithResult = await tx.gradingRun.findFirst({
            where: { submissionId, result: { isNot: null } },
            orderBy: [{ attempt: 'desc' }, { id: 'desc' }],
            select: {
              result: {
                select: { id: true },
              },
            },
          });

          const targetResultId = latestRunWithResult?.result?.id;
          if (!targetResultId) {
            return { kind: 'no_result' as const };
          }

          const lockedResultRows = await tx.$queryRaw<
            Array<{ id: string; score_total: Prisma.Decimal }>
          >`
            SELECT id, score_total FROM results WHERE id = ${targetResultId}::uuid FOR UPDATE
          `;

          if (lockedResultRows.length === 0) {
            return { kind: 'no_result' as const };
          }

          const existingAdjustments = await tx.scoreAdjustment.findMany({
            where: { resultId: targetResultId },
            select: { delta: true },
          });

          if (existingAdjustments.length >= MAX_ADJUSTMENTS_PER_RESULT) {
            return { kind: 'too_many_adjustments' as const };
          }

          const created = await tx.scoreAdjustment.create({
            data: {
              resultId: targetResultId,
              userId: actor.id,
              delta,
              note,
            },
          });

          await tx.auditLog.create({
            data: {
              userId: actor.id,
              action: 'submission.adjustment.create',
              target: submissionId,
            },
          });

          const automatedScore = Number(lockedResultRows[0].score_total);
          const allDeltas = [...existingAdjustments.map((row) => Number(row.delta)), delta];
          const computedEffective = effectiveScore(automatedScore, allDeltas);

          const payload: CreateSubmissionAdjustmentResponse = {
            id: created.id,
            submissionId,
            resultId: created.resultId,
            delta: Number(created.delta),
            note: created.note,
            reviewerId: created.userId,
            createdAt: created.createdAt.toISOString(),
            automatedScore,
            effectiveScore: computedEffective,
          };

          return { kind: 'created' as const, payload };
        });

        if (txResult.kind === 'not_found') {
          res.status(404).json({ error: 'not_found' });
          return;
        }

        if (txResult.kind === 'no_result') {
          res.status(409).json({ error: 'no_result' });
          return;
        }

        if (txResult.kind === 'too_many_adjustments') {
          res.status(409).json({ error: 'too_many_adjustments' });
          return;
        }

        logger.info(
          {
            outcome: 'created',
            submissionId,
            resultId: txResult.payload.resultId,
            userId: actor.id,
          },
          'Submission score adjustment created',
        );
        res.status(201).json(txResult.payload);
      } catch (err: unknown) {
        logger.error(
          {
            outcome: 'error',
            submissionId,
            userId: actor.id,
            errorType: err instanceof Error ? err.name : 'Error',
          },
          'Failed to create submission adjustment',
        );
        res.status(500).json({ error: 'internal_error' });
      }
    },
  );
}
