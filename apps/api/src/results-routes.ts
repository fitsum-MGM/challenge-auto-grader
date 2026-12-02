import { Prisma, type PrismaClient } from '@grader/db';
import { effectiveScore, scoreResultSchema } from '@grader/scoring';
import type express from 'express';
import { z } from 'zod';
import type { AuthLogger } from './app.js';
import type { AuthMiddleware } from './auth-middleware.js';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_ADJUSTMENTS_PER_RESULT = 50;
// Disallow C0 control characters (0x00..0x1F) and DEL (0x7F) except tab (0x09) and newline (0x0A).
// eslint-disable-next-line no-control-regex
const DISALLOWED_CONTROL_CHARS_REGEX = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/;

function hasAtMostTwoDecimals(value: number): boolean {
  const scaled = value * 100;
  return Math.abs(scaled - Math.round(scaled)) < 1e-9;
}

const createAdjustmentBodySchema = z
  .object({
    delta: z
      .number()
      .finite()
      .min(-100)
      .max(100)
      .refine((v) => v !== 0, { message: 'Delta must be non-zero' })
      .refine(hasAtMostTwoDecimals, { message: 'Delta must have at most 2 decimal places' }),
    note: z
      .string()
      .trim()
      .min(1)
      .max(1000)
      .refine((v) => !DISALLOWED_CONTROL_CHARS_REGEX.test(v), {
        message: 'Note contains disallowed control characters',
      }),
  })
  .strict();

export interface RegisterResultRoutesDeps {
  app: express.Express;
  db: PrismaClient;
  logger: AuthLogger;
  requireAuth: AuthMiddleware['requireAuth'];
  requireRole: AuthMiddleware['requireRole'];
}

/**
 * Register reviewer/admin score adjustment and result detail endpoints.
 */
export function registerResultRoutes(deps: RegisterResultRoutesDeps): void {
  const { app, db, logger, requireAuth, requireRole } = deps;

  app.post(
    '/results/:resultId/adjustments',
    requireAuth,
    requireRole('admin', 'reviewer'),
    async (req, res) => {
      res.set('Cache-Control', 'no-store');

      const actor = req.user;
      if (!actor) {
        res.status(401).set('WWW-Authenticate', 'Bearer').json({ error: 'unauthorized' });
        return;
      }

      const rawResultId = req.params.resultId;
      const resultId = typeof rawResultId === 'string' ? rawResultId : '';
      if (!UUID_REGEX.test(resultId)) {
        res.status(400).json({ error: 'invalid_request' });
        return;
      }

      const parsedBody = createAdjustmentBodySchema.safeParse(req.body);
      if (!parsedBody.success) {
        res.status(400).json({ error: 'invalid_request' });
        return;
      }

      const { delta, note } = parsedBody.data;

      try {
        const txResult = await db.$transaction(async (tx) => {
          // Lock the parent result row so concurrent requests serialize their 50-adjustment cap check.
          const lockedRows = await tx.$queryRaw<Array<{ id: string; score_total: Prisma.Decimal }>>`
            SELECT id, score_total FROM results WHERE id = ${resultId}::uuid FOR UPDATE
          `;

          if (lockedRows.length === 0) {
            return { kind: 'not_found' as const };
          }

          const existingAdjustments = await tx.scoreAdjustment.findMany({
            where: { resultId },
            select: { delta: true },
          });

          if (existingAdjustments.length >= MAX_ADJUSTMENTS_PER_RESULT) {
            return { kind: 'too_many_adjustments' as const };
          }

          const created = await tx.scoreAdjustment.create({
            data: {
              resultId,
              userId: actor.id,
              delta,
              note,
            },
          });

          await tx.auditLog.create({
            data: {
              userId: actor.id,
              action: 'score.adjustment.create',
              target: resultId,
            },
          });

          const automatedScore = Number(lockedRows[0].score_total);
          const allDeltas = [...existingAdjustments.map((row) => Number(row.delta)), delta];
          const computedEffective = effectiveScore(automatedScore, allDeltas);

          return {
            kind: 'created' as const,
            payload: {
              id: created.id,
              resultId: created.resultId,
              delta: Number(created.delta),
              createdAt: created.createdAt.toISOString(),
              effectiveScore: computedEffective,
            },
          };
        });

        if (txResult.kind === 'not_found') {
          logger.info({ outcome: 'not_found', resultId, userId: actor.id }, 'Result not found');
          res.status(404).json({ error: 'not_found' });
          return;
        }

        if (txResult.kind === 'too_many_adjustments') {
          logger.warn(
            { outcome: 'too_many_adjustments', resultId, userId: actor.id },
            'Adjustment limit exceeded for result',
          );
          res.status(409).json({ error: 'too_many_adjustments' });
          return;
        }

        logger.info({ outcome: 'created', resultId, userId: actor.id }, 'Score adjustment created');
        res.status(201).json(txResult.payload);
      } catch (err: unknown) {
        logger.error(
          {
            outcome: 'error',
            resultId,
            userId: actor.id,
            errorType: err instanceof Error ? err.name : 'Error',
          },
          'Failed to create score adjustment',
        );
        res.status(500).json({ error: 'internal_error' });
      }
    },
  );

  app.get('/results/:resultId', requireAuth, requireRole('admin', 'reviewer'), async (req, res) => {
    res.set('Cache-Control', 'no-store');

    const actor = req.user;
    if (!actor) {
      res.status(401).set('WWW-Authenticate', 'Bearer').json({ error: 'unauthorized' });
      return;
    }

    const rawResultId = req.params.resultId;
    const resultId = typeof rawResultId === 'string' ? rawResultId : '';
    if (!UUID_REGEX.test(resultId)) {
      res.status(400).json({ error: 'invalid_request' });
      return;
    }

    try {
      const result = await db.result.findUnique({
        where: { id: resultId },
        select: {
          id: true,
          runId: true,
          testsPassed: true,
          testsTotal: true,
          scoreTotal: true,
          scoreBreakdown: true,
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
      });

      if (!result) {
        logger.info({ outcome: 'not_found', resultId, userId: actor.id }, 'Result not found');
        res.status(404).json({ error: 'not_found' });
        return;
      }

      const breakdown = scoreResultSchema.parse(result.scoreBreakdown);
      const automatedScore = Number(result.scoreTotal);
      const deltas = result.scoreAdjustments.map((adj) => Number(adj.delta));
      const computedEffective = effectiveScore(automatedScore, deltas);

      logger.info({ outcome: 'fetched', resultId, userId: actor.id }, 'Result fetched');
      res.status(200).json({
        id: result.id,
        runId: result.runId,
        scoringVersion: breakdown.scoringVersion,
        automatedScore,
        effectiveScore: computedEffective,
        partial: breakdown.partial,
        unmeasured: breakdown.unmeasured,
        testsPassed: result.testsPassed,
        testsTotal: result.testsTotal,
        breakdown,
        adjustments: result.scoreAdjustments.map((adj) => ({
          id: adj.id,
          delta: Number(adj.delta),
          note: adj.note,
          reviewerId: adj.userId,
          createdAt: adj.createdAt.toISOString(),
        })),
        advisory: true,
      });
    } catch (err: unknown) {
      logger.error(
        {
          outcome: 'error',
          resultId,
          userId: actor.id,
          errorType: err instanceof Error ? err.name : 'Error',
        },
        'Failed to fetch result',
      );
      res.status(500).json({ error: 'internal_error' });
    }
  });
}
