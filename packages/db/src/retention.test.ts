import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  assertTestDatabaseUrl,
  createDbClient,
  purgeExpiredSubmissions,
  truncateAllTables,
  type PrismaClient,
} from './index.js';

describe('purgeExpiredSubmissions', () => {
  let db: PrismaClient;
  let logDir: string;

  beforeAll(() => {
    const url = assertTestDatabaseUrl(process.env.TEST_DATABASE_URL);
    db = createDbClient(url);
    logDir = mkdtempSync(join(tmpdir(), 'grader-retention-test-'));
  });

  beforeEach(async () => {
    await truncateAllTables(db);
  });

  afterAll(async () => {
    rmSync(logDir, { recursive: true, force: true });
    await db.$disconnect();
  });

  it('deletes expired submissions, dependent records, log files, and orphaned candidates while keeping recent data', async () => {
    const now = new Date('2026-12-07T00:00:00.000Z');
    const oldDate = new Date('2026-08-01T00:00:00.000Z'); // > 90 days old
    const recentDate = new Date('2026-12-01T00:00:00.000Z'); // 6 days old

    const challenge = await db.challenge.create({
      data: {
        name: 'Retention Challenge',
        repo: 'org/retention-challenge',
        runnerType: 'node-crud',
        config: {},
      },
    });

    const orphanCandidate = await db.candidate.create({
      data: { githubUsername: 'expired-only-user' },
    });
    const activeCandidate = await db.candidate.create({
      data: { githubUsername: 'active-user' },
    });
    const adminUser = await db.user.create({
      data: {
        email: 'retention-admin@example.com',
        passwordHash: 'hash',
        role: 'admin',
      },
    });

    const oldLogPath = join(logDir, 'old-run.log');
    const recentLogPath = join(logDir, 'recent-run.log');
    writeFileSync(oldLogPath, 'expired raw log');
    writeFileSync(recentLogPath, 'recent raw log');

    const oldSubmission = await db.submission.create({
      data: {
        challengeId: challenge.id,
        candidateId: orphanCandidate.id,
        prNumber: 1,
        commitSha: '1'.repeat(40),
        status: 'completed',
        createdAt: oldDate,
      },
    });

    const recentSubmission = await db.submission.create({
      data: {
        challengeId: challenge.id,
        candidateId: activeCandidate.id,
        prNumber: 2,
        commitSha: '2'.repeat(40),
        status: 'completed',
        createdAt: recentDate,
      },
    });

    const oldRun = await db.gradingRun.create({
      data: {
        submissionId: oldSubmission.id,
        status: 'completed',
        attempt: 1,
      },
    });
    const recentRun = await db.gradingRun.create({
      data: {
        submissionId: recentSubmission.id,
        status: 'completed',
        attempt: 1,
      },
    });

    const oldResult = await db.result.create({
      data: {
        runId: oldRun.id,
        testsPassed: 5,
        testsTotal: 5,
        quality: {},
        scoreTotal: 90,
        scoreBreakdown: {},
        logReference: oldLogPath,
      },
    });
    await db.result.create({
      data: {
        runId: recentRun.id,
        testsPassed: 5,
        testsTotal: 5,
        quality: {},
        scoreTotal: 95,
        scoreBreakdown: {},
        logReference: recentLogPath,
      },
    });

    await db.scoreAdjustment.create({
      data: {
        resultId: oldResult.id,
        userId: adminUser.id,
        delta: 2.5,
        note: 'Manual bonus',
      },
    });
    await db.submissionStatusRecord.create({
      data: {
        submissionId: oldSubmission.id,
        state: 'success',
      },
    });
    const [submissionAId, submissionBId] = [oldSubmission.id, recentSubmission.id].sort();
    await db.similarityFlag.create({
      data: {
        submissionAId,
        submissionBId,
        similarity: 0.9,
        details: {},
      },
    });

    const result = await purgeExpiredSubmissions({
      db,
      retentionDays: 90,
      actorUserId: adminUser.id,
      now: () => now,
    });

    expect(result.deletedSubmissions).toBe(1);
    expect(result.deletedLogs).toBe(1);
    expect(result.deletedCandidates).toBe(1);

    expect(existsSync(oldLogPath)).toBe(false);
    expect(existsSync(recentLogPath)).toBe(true);

    expect(await db.submission.findMany()).toHaveLength(1);
    expect(await db.submission.findUnique({ where: { id: recentSubmission.id } })).not.toBeNull();
    expect(await db.candidate.findUnique({ where: { id: orphanCandidate.id } })).toBeNull();
    expect(await db.candidate.findUnique({ where: { id: activeCandidate.id } })).not.toBeNull();
    expect(await db.similarityFlag.findMany()).toHaveLength(0);

    const auditLogs = await db.auditLog.findMany({ where: { action: 'retention.purge' } });
    expect(auditLogs).toHaveLength(1);
    expect(auditLogs[0]?.userId).toBe(adminUser.id);
    expect(auditLogs[0]?.target).toBe('submissions=1,logs=1,candidates=1');
    expect(auditLogs[0]?.target).not.toContain('expired-only-user');
  });

  it('safely ignores already-missing log files and returns zero counts when nothing is expired', async () => {
    const result = await purgeExpiredSubmissions({
      db,
      retentionDays: 90,
      now: () => new Date('2026-12-07T00:00:00.000Z'),
    });

    expect(result.deletedSubmissions).toBe(0);
    expect(result.deletedLogs).toBe(0);
    expect(result.deletedCandidates).toBe(0);

    const auditLogs = await db.auditLog.findMany({ where: { action: 'retention.purge' } });
    expect(auditLogs).toHaveLength(1);
    expect(auditLogs[0]?.target).toBe('submissions=0,logs=0,candidates=0');
  });
});
