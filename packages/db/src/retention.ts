import { stat, unlink } from 'node:fs/promises';
import type { PrismaClient } from './generated/prisma/client.js';

const MS_PER_DAY = 24 * 60 * 60 * 1000;

export interface PurgeExpiredSubmissionsOptions {
  db: PrismaClient;
  retentionDays: number;
  actorUserId?: string | null;
  now?: () => Date;
  deleteLogFile?: (logReference: string) => Promise<boolean>;
}

export interface RetentionPurgeResult {
  deletedSubmissions: number;
  deletedLogs: number;
  deletedCandidates: number;
  cutoffDate: Date;
}

async function defaultDeleteLogFile(logReference: string): Promise<boolean> {
  if (
    typeof logReference !== 'string' ||
    logReference.length === 0 ||
    logReference.includes('\0')
  ) {
    return false;
  }

  try {
    const info = await stat(logReference);
    if (!info.isFile()) {
      return false;
    }
    await unlink(logReference);
    return true;
  } catch (err: unknown) {
    const code = (err as { code?: string }).code;
    if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'EISDIR' || code === 'ENAMETOOLONG') {
      return false;
    }
    throw err;
  }
}

/**
 * Purge submissions older than `retentionDays`, their dependent records, raw log files,
 * and any orphaned candidate profiles, recording an audit log entry without PII.
 */
export async function purgeExpiredSubmissions(
  options: PurgeExpiredSubmissionsOptions,
): Promise<RetentionPurgeResult> {
  const { db, retentionDays, actorUserId = null, now = () => new Date() } = options;
  if (!Number.isInteger(retentionDays) || retentionDays <= 0) {
    throw new Error('retentionDays must be a positive integer');
  }

  const deleteLog = options.deleteLogFile ?? defaultDeleteLogFile;
  const currentTime = now();
  const cutoffDate = new Date(currentTime.getTime() - retentionDays * MS_PER_DAY);

  const expiredSubmissions = await db.submission.findMany({
    where: { createdAt: { lt: cutoffDate } },
    select: { id: true, candidateId: true },
  });

  if (expiredSubmissions.length === 0) {
    await db.auditLog.create({
      data: {
        userId: actorUserId,
        action: 'retention.purge',
        target: 'submissions=0,logs=0,candidates=0',
      },
    });
    return {
      deletedSubmissions: 0,
      deletedLogs: 0,
      deletedCandidates: 0,
      cutoffDate,
    };
  }

  const expiredSubmissionIds = expiredSubmissions.map((s) => s.id);
  const affectedCandidateIds = Array.from(new Set(expiredSubmissions.map((s) => s.candidateId)));

  const expiredRuns = await db.gradingRun.findMany({
    where: { submissionId: { in: expiredSubmissionIds } },
    select: {
      id: true,
      result: {
        select: {
          id: true,
          logReference: true,
        },
      },
    },
  });

  const expiredRunIds = expiredRuns.map((r) => r.id);
  const expiredResultIds: string[] = [];
  const logReferences: string[] = [];

  for (const run of expiredRuns) {
    if (run.result) {
      expiredResultIds.push(run.result.id);
      if (run.result.logReference) {
        logReferences.push(run.result.logReference);
      }
    }
  }

  let deletedLogs = 0;
  for (const logRef of logReferences) {
    if (await deleteLog(logRef)) {
      deletedLogs += 1;
    }
  }

  const { deletedSubmissions, deletedCandidates } = await db.$transaction(async (tx) => {
    if (expiredResultIds.length > 0) {
      await tx.scoreAdjustment.deleteMany({
        where: { resultId: { in: expiredResultIds } },
      });
      await tx.result.deleteMany({
        where: { id: { in: expiredResultIds } },
      });
    }

    if (expiredRunIds.length > 0) {
      await tx.gradingRun.deleteMany({
        where: { id: { in: expiredRunIds } },
      });
    }

    await tx.similarityFlag.deleteMany({
      where: {
        OR: [
          { submissionAId: { in: expiredSubmissionIds } },
          { submissionBId: { in: expiredSubmissionIds } },
        ],
      },
    });

    await tx.submissionStatusRecord.deleteMany({
      where: { submissionId: { in: expiredSubmissionIds } },
    });

    const deletedSubRes = await tx.submission.deleteMany({
      where: { id: { in: expiredSubmissionIds } },
    });

    const deletedCandRes = await tx.candidate.deleteMany({
      where: {
        id: { in: affectedCandidateIds },
        submissions: { none: {} },
      },
    });

    await tx.auditLog.create({
      data: {
        userId: actorUserId,
        action: 'retention.purge',
        target: `submissions=${deletedSubRes.count},logs=${deletedLogs},candidates=${deletedCandRes.count}`,
      },
    });

    return {
      deletedSubmissions: deletedSubRes.count,
      deletedCandidates: deletedCandRes.count,
    };
  });

  return {
    deletedSubmissions,
    deletedLogs,
    deletedCandidates,
    cutoffDate,
  };
}
