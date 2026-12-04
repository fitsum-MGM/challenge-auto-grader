import { type Prisma, type PrismaClient } from '@grader/db';
import {
  ReviewSimilarityFlagBodySchema,
  SimilarityFlagListQuerySchema,
  type ReviewSimilarityFlagResponse,
  type SimilarityFlagListItemDto,
  type SimilarityFlagListResponse,
} from '@grader/shared';
import type express from 'express';
import type { AuthLogger } from './app.js';
import type { AuthMiddleware } from './auth-middleware.js';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface RegisterSimilarityRoutesDeps {
  app: express.Express;
  db: PrismaClient;
  logger: AuthLogger;
  requireAuth: AuthMiddleware['requireAuth'];
  requireRole: AuthMiddleware['requireRole'];
}

function mergeReviewMetadata(
  existingDetails: unknown,
  actorId: string,
  note: string | undefined,
): Prisma.InputJsonValue {
  const base =
    typeof existingDetails === 'object' &&
    existingDetails !== null &&
    !Array.isArray(existingDetails)
      ? { ...(existingDetails as Record<string, unknown>) }
      : {};

  base.reviewedBy = actorId;
  base.reviewedAt = new Date().toISOString();
  if (note !== undefined) {
    base.reviewNote = note;
  }

  return base as Prisma.InputJsonValue;
}

/**
 * Register reviewer and admin endpoints for listing and reviewing similarity flags.
 */
export function registerSimilarityRoutes(deps: RegisterSimilarityRoutesDeps): void {
  const { app, db, logger, requireAuth, requireRole } = deps;

  app.get('/similarity/flags', requireAuth, requireRole('admin', 'reviewer'), async (req, res) => {
    res.set('Cache-Control', 'no-store');

    const actor = req.user;
    if (!actor) {
      res.status(401).set('WWW-Authenticate', 'Bearer').json({ error: 'unauthorized' });
      return;
    }

    const parsed = SimilarityFlagListQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      res.status(400).json({ error: 'invalid_request' });
      return;
    }

    const { challengeId, reviewed } = parsed.data;

    const where: Prisma.SimilarityFlagWhereInput = {
      ...(challengeId !== undefined ? { submissionA: { challengeId } } : {}),
      ...(reviewed === 'true'
        ? { reviewed: true }
        : reviewed === 'false'
          ? { reviewed: false }
          : {}),
    };

    try {
      const [flags, unreviewedCount] = await Promise.all([
        db.similarityFlag.findMany({
          where,
          orderBy: [{ similarity: 'desc' }, { id: 'asc' }],
          select: {
            id: true,
            submissionAId: true,
            submissionBId: true,
            similarity: true,
            details: true,
            reviewed: true,
            submissionA: {
              select: {
                challengeId: true,
                prNumber: true,
                challenge: { select: { name: true } },
                candidate: { select: { id: true, githubUsername: true } },
              },
            },
            submissionB: {
              select: {
                prNumber: true,
                candidate: { select: { id: true, githubUsername: true } },
              },
            },
          },
        }),
        db.similarityFlag.count({
          where: {
            reviewed: false,
            ...(challengeId !== undefined ? { submissionA: { challengeId } } : {}),
          },
        }),
      ]);

      const items: SimilarityFlagListItemDto[] = flags.map((flag) => ({
        id: flag.id,
        challengeId: flag.submissionA.challengeId,
        challengeName: flag.submissionA.challenge.name,
        submissionAId: flag.submissionAId,
        submissionBId: flag.submissionBId,
        candidateA: {
          id: flag.submissionA.candidate.id,
          githubUsername: flag.submissionA.candidate.githubUsername,
          prNumber: flag.submissionA.prNumber,
        },
        candidateB: {
          id: flag.submissionB.candidate.id,
          githubUsername: flag.submissionB.candidate.githubUsername,
          prNumber: flag.submissionB.prNumber,
        },
        similarity: Number(flag.similarity),
        details: flag.details,
        reviewed: flag.reviewed,
      }));

      const response: SimilarityFlagListResponse = {
        items,
        unreviewedCount,
      };
      res.status(200).json(response);
    } catch (err: unknown) {
      logger.error(
        {
          outcome: 'error',
          userId: actor.id,
          errorType: err instanceof Error ? err.name : 'Error',
        },
        'Failed to list similarity flags',
      );
      res.status(500).json({ error: 'internal_error' });
    }
  });

  app.patch(
    '/similarity/flags/:id/review',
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
      const flagId = typeof rawId === 'string' ? rawId : '';
      if (!UUID_REGEX.test(flagId)) {
        res.status(400).json({ error: 'invalid_request' });
        return;
      }

      const parsedBody = ReviewSimilarityFlagBodySchema.safeParse(req.body ?? {});
      if (!parsedBody.success) {
        res.status(400).json({ error: 'invalid_request' });
        return;
      }

      const { reviewed, note } = parsedBody.data;

      try {
        const txResult = await db.$transaction(async (tx) => {
          const existing = await tx.similarityFlag.findUnique({
            where: { id: flagId },
            select: { id: true, details: true },
          });

          if (!existing) {
            return { kind: 'not_found' as const };
          }

          const updatedDetails = mergeReviewMetadata(existing.details, actor.id, note);

          const updated = await tx.similarityFlag.update({
            where: { id: flagId },
            data: {
              reviewed,
              details: updatedDetails,
            },
            select: {
              id: true,
              reviewed: true,
              details: true,
            },
          });

          await tx.auditLog.create({
            data: {
              userId: actor.id,
              action: 'similarity.flag.review',
              target: flagId,
            },
          });

          const payload: ReviewSimilarityFlagResponse = {
            id: updated.id,
            reviewed: updated.reviewed,
            details: updated.details,
          };

          return { kind: 'updated' as const, payload };
        });

        if (txResult.kind === 'not_found') {
          res.status(404).json({ error: 'not_found' });
          return;
        }

        logger.info(
          { outcome: 'reviewed', flagId, reviewed: txResult.payload.reviewed, userId: actor.id },
          'Similarity flag reviewed',
        );
        res.status(200).json(txResult.payload);
      } catch (err: unknown) {
        logger.error(
          {
            outcome: 'error',
            flagId,
            userId: actor.id,
            errorType: err instanceof Error ? err.name : 'Error',
          },
          'Failed to review similarity flag',
        );
        res.status(500).json({ error: 'internal_error' });
      }
    },
  );
}
