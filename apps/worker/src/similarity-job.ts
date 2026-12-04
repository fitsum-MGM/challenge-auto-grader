import type { Prisma, PrismaClient } from '@grader/db';
import type { SubmissionFingerprintProfile } from '@grader/shared';
import { compareFingerprints } from '@grader/similarity';
import { z } from 'zod';
import type { ProcessSubmissionLogger } from './process-submission.js';

export const DEFAULT_SIMILARITY_THRESHOLD = 0.75;
const SIGNIFICANT_SIMILARITY_DELTA = 0.01;

const FingerprintProfileSchema = z.object({
  k: z.number().int().min(1),
  windowSize: z.number().int().min(1),
  fileCount: z.number().int().min(0),
  tokenCount: z.number().int().min(0),
  fingerprints: z.array(
    z.object({
      hash: z.string().min(1),
      file: z.string().min(1),
      line: z.number().int().min(1),
    }),
  ),
});

export function resolveSimilarityThreshold(challengeConfig: unknown): number {
  if (
    typeof challengeConfig !== 'object' ||
    challengeConfig === null ||
    Array.isArray(challengeConfig)
  ) {
    return DEFAULT_SIMILARITY_THRESHOLD;
  }
  const raw = (challengeConfig as { similarityThreshold?: unknown }).similarityThreshold;
  if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 && raw <= 1) {
    return raw;
  }
  return DEFAULT_SIMILARITY_THRESHOLD;
}

export interface RunSimilarityCheckDeps {
  db: PrismaClient;
  submissionId: string;
  runId: string;
  profile: SubmissionFingerprintProfile;
  logger: ProcessSubmissionLogger;
}

/**
 * Compare a completed submission's fingerprint profile against the latest completed
 * submission of every other candidate for the same challenge, upserting similarity_flags
 * for pairs meeting the challenge's threshold.
 */
export async function runSimilarityCheck(deps: RunSimilarityCheckDeps): Promise<number> {
  const { db, submissionId, runId, profile, logger } = deps;

  if (profile.fingerprints.length === 0) {
    return 0;
  }

  const current = await db.submission.findUnique({
    where: { id: submissionId },
    select: {
      id: true,
      challengeId: true,
      candidateId: true,
      challenge: {
        select: { id: true, repo: true, config: true },
      },
    },
  });

  if (!current) {
    return 0;
  }

  const threshold = resolveSimilarityThreshold(current.challenge.config);

  const peerSubmissions = await db.submission.findMany({
    where: {
      challengeId: current.challengeId,
      candidateId: { not: current.candidateId },
      status: 'completed',
    },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: {
      id: true,
      candidateId: true,
      gradingRuns: {
        where: { status: 'completed', result: { isNot: null } },
        orderBy: [{ attempt: 'desc' }, { id: 'desc' }],
        take: 1,
        select: {
          result: {
            select: { fingerprints: true },
          },
        },
      },
    },
  });

  // Compare only against the latest completed submission per distinct candidate.
  const seenCandidates = new Set<string>();
  let flagsUpserted = 0;

  for (const peer of peerSubmissions) {
    if (seenCandidates.has(peer.candidateId)) {
      continue;
    }
    seenCandidates.add(peer.candidateId);

    const rawPeerProfile = peer.gradingRuns[0]?.result?.fingerprints;
    if (rawPeerProfile === null || rawPeerProfile === undefined) {
      continue;
    }

    const parsedPeer = FingerprintProfileSchema.safeParse(rawPeerProfile);
    if (!parsedPeer.success) {
      continue;
    }

    const peerProfile = parsedPeer.data;
    if (peerProfile.k !== profile.k || peerProfile.windowSize !== profile.windowSize) {
      continue;
    }

    const comparison = compareFingerprints(profile, peerProfile);
    if (comparison.similarity < threshold) {
      continue;
    }

    const [submissionAId, submissionBId] =
      submissionId < peer.id ? [submissionId, peer.id] : [peer.id, submissionId];

    const existing = await db.similarityFlag.findUnique({
      where: {
        submissionAId_submissionBId: {
          submissionAId,
          submissionBId,
        },
      },
      select: {
        id: true,
        similarity: true,
        reviewed: true,
      },
    });

    const detailsJson = comparison.details as unknown as Prisma.InputJsonValue;

    if (existing) {
      const significantChange =
        Math.abs(Number(existing.similarity) - comparison.similarity) >=
        SIGNIFICANT_SIMILARITY_DELTA;
      await db.similarityFlag.update({
        where: { id: existing.id },
        data: {
          similarity: comparison.similarity,
          details: detailsJson,
          reviewed: significantChange ? false : existing.reviewed,
        },
      });
    } else {
      await db.similarityFlag.create({
        data: {
          submissionAId,
          submissionBId,
          similarity: comparison.similarity,
          details: detailsJson,
          reviewed: false,
        },
      });
    }

    flagsUpserted += 1;
  }

  logger.info(
    {
      submission_id: submissionId,
      run_id: runId,
      challenge: current.challenge.repo,
      threshold,
      candidatesCompared: seenCandidates.size,
      flagsUpserted,
    },
    'Completed similarity check for submission',
  );

  return flagsUpserted;
}

/**
 * Isolated wrapper ensuring similarity errors never fail the primary grading run.
 */
export async function runSimilarityCheckSafely(deps: RunSimilarityCheckDeps): Promise<void> {
  try {
    await runSimilarityCheck(deps);
  } catch (err: unknown) {
    deps.logger.error(
      {
        submission_id: deps.submissionId,
        run_id: deps.runId,
        challenge: 'unknown',
        errorType: err instanceof Error ? err.name : 'Error',
      },
      'Similarity check failed; primary grading run unaffected',
    );
  }
}
