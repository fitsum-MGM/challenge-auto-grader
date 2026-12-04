import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  assertTestDatabaseUrl,
  createDbClient,
  truncateAllTables,
  type PrismaClient,
} from '@grader/db';
import type { InstallationTokenProvider } from '@grader/github';
import {
  createRunnerRegistry,
  type ChallengeRunner,
  type HarnessReport,
  type RunnerResult,
} from '@grader/runners';
import { SubmissionArchiveError, SubmissionFetchError } from '@grader/sandbox';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { TransientHandlerError } from './handler.js';
import { processSubmission, type ProcessSubmissionLogger } from './process-submission.js';
import {
  createRunWorkspaceDir,
  createRunnerHandler,
  type SubmissionFetcher,
} from './runner-handler.js';

function makeCapturingLogger(): {
  logger: ProcessSubmissionLogger;
  entries: Array<{ level: string; obj: Record<string, unknown>; msg?: string }>;
} {
  const entries: Array<{ level: string; obj: Record<string, unknown>; msg?: string }> = [];
  return {
    entries,
    logger: {
      info: (obj, msg) => entries.push({ level: 'info', obj, msg }),
      warn: (obj, msg) => entries.push({ level: 'warn', obj, msg }),
      error: (obj, msg) => entries.push({ level: 'error', obj, msg }),
    },
  };
}

function makeReport(overrides: Partial<HarnessReport> = {}): HarnessReport {
  return {
    schemaVersion: 1,
    harness: { id: 'node-crud', version: '1.0.0' },
    port: 3000,
    serverReady: true,
    readyMs: 25,
    tests: [
      {
        id: 'list-persons',
        requirement: 'README-2',
        level: 'required',
        status: 'passed',
        durationMs: 5,
      },
    ],
    ...overrides,
  };
}

function makeFakeGithub(secretToken = 'ghs_secret_token_canary_9911'): InstallationTokenProvider {
  return {
    getInstallationToken: () =>
      Promise.resolve({
        token: secretToken,
        expiresAt: new Date(Date.now() + 3600_000),
      }),
    getRepositoryInstallationId: () => Promise.resolve(12345),
  };
}

function makeOkFetcher(): SubmissionFetcher {
  return (opts) => {
    const ws = join(opts.sandboxRoot, 'extracted');
    mkdirSync(ws, { recursive: true });
    writeFileSync(join(ws, 'index.js'), 'console.log(1);');
    return Promise.resolve({
      workspaceDir: ws,
      entryCount: 1,
      totalBytes: 15,
      cleanup: () => rmSync(ws, { recursive: true, force: true }),
    });
  };
}

describe('createRunnerHandler', () => {
  let db: PrismaClient;
  let sandboxRoot: string;

  beforeAll(() => {
    const dbUrl = assertTestDatabaseUrl(process.env.TEST_DATABASE_URL);
    db = createDbClient(dbUrl);
    sandboxRoot = mkdtempSync(join(tmpdir(), 'worker-runner-handler-'));
  });

  beforeEach(async () => {
    await truncateAllTables(db);
    for (const entry of readdirSync(sandboxRoot)) {
      rmSync(join(sandboxRoot, entry), { recursive: true, force: true });
    }
  });

  afterAll(async () => {
    await db.$disconnect();
    rmSync(sandboxRoot, { recursive: true, force: true });
  });

  async function seedSubmission(runnerType = 'node-crud') {
    const challenge = await db.challenge.create({
      data: {
        name: 'Node CRUD',
        repo: `org/node-crud-${randomUUID().slice(0, 8)}`,
        runnerType,
        config: {},
      },
    });
    const candidate = await db.candidate.create({
      data: { githubUsername: `cand-${randomUUID().slice(0, 8)}` },
    });
    const submission = await db.submission.create({
      data: {
        challengeId: challenge.id,
        candidateId: candidate.id,
        prNumber: 1,
        commitSha: 'a'.repeat(40),
        status: 'queued',
      },
    });
    return submission;
  }

  it('stores runner_output, marks run and submission completed, and removes the workspace', async () => {
    const sub = await seedSubmission();
    const { logger } = makeCapturingLogger();
    const registry = createRunnerRegistry();
    registry.register({
      id: 'node-crud',
      run: () =>
        Promise.resolve({
          outcome: 'completed',
          report: makeReport(),
          findings: [],
          server: { exitedEarly: false, exitCode: 0, oomKilled: false },
        }),
    });

    const handler = createRunnerHandler({
      db,
      registry,
      github: makeFakeGithub(),
      sandboxRoot,
      logger,
      fetchAndExtractSubmission: makeOkFetcher(),
    });

    const outcome = await processSubmission({ db, handler, logger }, { submissionId: sub.id });
    expect(outcome).toBe('processed');

    const updatedSub = await db.submission.findUniqueOrThrow({ where: { id: sub.id } });
    expect(updatedSub.status).toBe('completed');

    const runs = await db.gradingRun.findMany({ where: { submissionId: sub.id } });
    expect(runs).toHaveLength(1);
    expect(runs[0].status).toBe('completed');
    expect(runs[0].runnerOutput).toEqual({
      schemaVersion: 2,
      attempts: [
        {
          report: makeReport(),
          findings: [],
          server: { exitedEarly: false, exitCode: 0, oomKilled: false },
          outcome: 'completed',
        },
      ],
      selectedAttempt: 0,
    });
    expect(readdirSync(sandboxRoot)).toHaveLength(0);
  });

  it('maps timed_out, runner error with fixed code, and unknown_runner', async () => {
    const subTimeout = await seedSubmission();
    const subError = await seedSubmission();
    const subUnknown = await seedSubmission('missing-runner');
    const { logger } = makeCapturingLogger();

    let nextResult: RunnerResult = { outcome: 'timed_out', report: null, findings: [] };
    const registry = createRunnerRegistry();
    registry.register({
      id: 'node-crud',
      run: () => Promise.resolve(nextResult),
    });

    const handler = createRunnerHandler({
      db,
      registry,
      github: makeFakeGithub(),
      sandboxRoot,
      logger,
      fetchAndExtractSubmission: makeOkFetcher(),
    });

    await processSubmission({ db, handler, logger }, { submissionId: subTimeout.id });
    expect((await db.submission.findUniqueOrThrow({ where: { id: subTimeout.id } })).status).toBe(
      'timed_out',
    );

    nextResult = {
      outcome: 'error',
      report: null,
      findings: [],
      errorCode: 'image_missing',
    };
    await processSubmission({ db, handler, logger }, { submissionId: subError.id });
    const errRuns = await db.gradingRun.findMany({ where: { submissionId: subError.id } });
    expect(errRuns[0].status).toBe('error');
    expect(errRuns[0].failureReason).toBe('image_missing');

    await processSubmission({ db, handler, logger }, { submissionId: subUnknown.id });
    const unkRuns = await db.gradingRun.findMany({ where: { submissionId: subUnknown.id } });
    expect(unkRuns[0].status).toBe('error');
    expect(unkRuns[0].failureReason).toBe('unknown_runner');
  });

  it('requeues on transient download failure on attempt 1 and succeeds on attempt 2 with two runs', async () => {
    const sub = await seedSubmission();
    const { logger } = makeCapturingLogger();
    const registry = createRunnerRegistry();
    registry.register({
      id: 'node-crud',
      run: () =>
        Promise.resolve({
          outcome: 'completed',
          report: makeReport(),
          findings: [],
        }),
    });

    let attempts = 0;
    const fetcher: SubmissionFetcher = (opts) => {
      attempts += 1;
      if (attempts === 1) {
        return Promise.reject(new SubmissionFetchError('network failure', 503));
      }
      return makeOkFetcher()(opts);
    };

    const handler = createRunnerHandler({
      db,
      registry,
      github: makeFakeGithub(),
      sandboxRoot,
      logger,
      fetchAndExtractSubmission: fetcher,
    });

    await expect(
      processSubmission(
        { db, handler, logger, attemptsMade: 0, maxAttempts: 3 },
        { submissionId: sub.id },
      ),
    ).rejects.toThrow(TransientHandlerError);

    expect((await db.submission.findUniqueOrThrow({ where: { id: sub.id } })).status).toBe(
      'queued',
    );

    await processSubmission(
      { db, handler, logger, attemptsMade: 1, maxAttempts: 3 },
      { submissionId: sub.id },
    );

    expect((await db.submission.findUniqueOrThrow({ where: { id: sub.id } })).status).toBe(
      'completed',
    );
    const runs = await db.gradingRun.findMany({
      where: { submissionId: sub.id },
      orderBy: { attempt: 'asc' },
    });
    expect(runs).toHaveLength(2);
    expect(runs[0].status).toBe('error');
    expect(runs[1].status).toBe('completed');
    expect(readdirSync(sandboxRoot)).toHaveLength(0);
  });

  it('marks archive_rejected as failed without retry', async () => {
    const sub = await seedSubmission();
    const { logger } = makeCapturingLogger();
    const registry = createRunnerRegistry();
    registry.register({
      id: 'node-crud',
      run: () => Promise.resolve({ outcome: 'completed', report: makeReport(), findings: [] }),
    });

    const handler = createRunnerHandler({
      db,
      registry,
      github: makeFakeGithub(),
      sandboxRoot,
      logger,
      fetchAndExtractSubmission: () =>
        Promise.reject(new SubmissionArchiveError('symlink not allowed')),
    });

    const outcome = await processSubmission(
      { db, handler, logger, attemptsMade: 0, maxAttempts: 3 },
      { submissionId: sub.id },
    );
    expect(outcome).toBe('processed');
    const updatedSub = await db.submission.findUniqueOrThrow({ where: { id: sub.id } });
    expect(updatedSub.status).toBe('failed');
    const runs = await db.gradingRun.findMany({ where: { submissionId: sub.id } });
    expect(runs[0].failureReason).toBe('archive_rejected');
    expect(readdirSync(sandboxRoot)).toHaveLength(0);
  });

  it('always removes the workspace on success, runner error, thrown error, abort, and archive rejection', async () => {
    const { logger } = makeCapturingLogger();
    const createdDirs: string[] = [];

    const trackingFetcher: SubmissionFetcher = async (opts) => {
      createdDirs.push(opts.sandboxRoot);
      return makeOkFetcher()(opts);
    };

    let mode: 'ok' | 'err' | 'throw' | 'abort' = 'ok';
    const registry = createRunnerRegistry();
    registry.register({
      id: 'node-crud',
      run: ({ signal }) => {
        if (mode === 'err') {
          return Promise.resolve({
            outcome: 'error',
            report: null,
            findings: [],
            errorCode: 'image_missing',
          });
        }
        if (mode === 'throw') {
          return Promise.reject(new Error('unexpected crash'));
        }
        if (mode === 'abort') {
          return new Promise<RunnerResult>((resolve) => {
            signal?.addEventListener('abort', () =>
              resolve({ outcome: 'timed_out', report: null, findings: [] }),
            );
          });
        }
        return Promise.resolve({ outcome: 'completed', report: makeReport(), findings: [] });
      },
    });

    const handler = createRunnerHandler({
      db,
      registry,
      github: makeFakeGithub(),
      sandboxRoot,
      logger,
      fetchAndExtractSubmission: trackingFetcher,
    });

    for (const m of ['ok', 'err', 'throw', 'abort'] as const) {
      mode = m;
      const sub = await seedSubmission();
      await processSubmission(
        { db, handler, logger, jobTimeoutMs: m === 'abort' ? 50 : 5000 },
        { submissionId: sub.id },
      );
    }

    const subArchive = await seedSubmission();
    const archiveHandler = createRunnerHandler({
      db,
      registry,
      github: makeFakeGithub(),
      sandboxRoot,
      logger,
      fetchAndExtractSubmission: (opts) => {
        createdDirs.push(opts.sandboxRoot);
        return Promise.reject(new SubmissionArchiveError('bad tar'));
      },
    });
    await processSubmission(
      { db, handler: archiveHandler, logger },
      { submissionId: subArchive.id },
    );

    expect(createdDirs.length).toBeGreaterThanOrEqual(5);
    for (const dir of createdDirs) {
      expect(existsSync(dir)).toBe(false);
    }
    expect(readdirSync(sandboxRoot)).toHaveLength(0);
  });

  it('aborts the runner on job timeout, marks run timed_out, and removes the workspace', async () => {
    const sub = await seedSubmission();
    const { logger } = makeCapturingLogger();
    const registry = createRunnerRegistry();
    let abortedSeen = false;

    const slowRunner: ChallengeRunner = {
      id: 'node-crud',
      run: ({ signal }) =>
        new Promise((resolve) => {
          signal?.addEventListener('abort', () => {
            abortedSeen = true;
            resolve({ outcome: 'timed_out', report: null, findings: [] });
          });
        }),
    };
    registry.register(slowRunner);

    const handler = createRunnerHandler({
      db,
      registry,
      github: makeFakeGithub(),
      sandboxRoot,
      logger,
      fetchAndExtractSubmission: makeOkFetcher(),
    });

    await processSubmission({ db, handler, logger, jobTimeoutMs: 60 }, { submissionId: sub.id });

    expect(abortedSeen).toBe(true);
    const updatedSub = await db.submission.findUniqueOrThrow({ where: { id: sub.id } });
    expect(updatedSub.status).toBe('timed_out');
    expect(readdirSync(sandboxRoot)).toHaveLength(0);
  });

  it('rejects oversized or invalid runner_output with invalid_report and stores nothing', async () => {
    const subOversized = await seedSubmission();
    const subInvalid = await seedSubmission();
    const { logger } = makeCapturingLogger();

    const manyTests = Array.from({ length: 200 }, (_, i) => ({
      id: `${'t'.repeat(55)}-${i}`,
      requirement: 'R'.repeat(32),
      level: 'required' as const,
      status: 'passed' as const,
      durationMs: 1,
      code: 'c'.repeat(40),
    }));

    const largeTests = Array.from({ length: 200 }, (_, i) => ({
      id: `${'a'.repeat(60)}-${String(i).padStart(3, '0')}`,
      requirement: 'R'.repeat(32),
      level: 'required' as const,
      status: 'passed' as const,
      durationMs: 1000,
      code: 'c'.repeat(40),
      expected: 200,
      actual: 200,
    }));
    // Ensure JSON is > 128 KiB by adding extra findings if needed, or checking byte size:
    // Actually 200 tests * ~210 bytes = ~42KB; to exceed 128 KiB cleanly in a unit test,
    // we can test invalid report (201 tests) and an oversized object via a runner returning > 128 KiB:
    const oversizedReport = {
      ...makeReport(),
      tests: largeTests,
      extraPadding: 'x'.repeat(140 * 1024),
    } as unknown as HarnessReport;

    let currentReport: HarnessReport = oversizedReport;
    const registry = createRunnerRegistry();
    registry.register({
      id: 'node-crud',
      run: () => Promise.resolve({ outcome: 'completed', report: currentReport, findings: [] }),
    });

    const handler = createRunnerHandler({
      db,
      registry,
      github: makeFakeGithub(),
      sandboxRoot,
      logger,
      fetchAndExtractSubmission: makeOkFetcher(),
    });

    await processSubmission({ db, handler, logger }, { submissionId: subOversized.id });
    const runOversized = await db.gradingRun.findFirstOrThrow({
      where: { submissionId: subOversized.id },
    });
    expect(runOversized.status).toBe('error');
    expect(runOversized.failureReason).toBe('invalid_report');
    expect(runOversized.runnerOutput).toBeNull();

    // Also test a valid-shaped report that exceeds 128 KiB? Wait: max 200 tests * ~220B is ~44 KiB,
    // so any valid HarnessReport is < 128 KiB; invalid_report catches both oversized and schema-invalid.
    currentReport = { ...makeReport(), tests: [...manyTests, ...manyTests].slice(0, 201) };
    await processSubmission({ db, handler, logger }, { submissionId: subInvalid.id });
    const runInvalid = await db.gradingRun.findFirstOrThrow({
      where: { submissionId: subInvalid.id },
    });
    expect(runInvalid.status).toBe('error');
    expect(runInvalid.failureReason).toBe('invalid_report');
    expect(runInvalid.runnerOutput).toBeNull();
  });

  it('never logs or stores the installation token or private key', async () => {
    const tokenCanary = 'ghs_CANARY_TOKEN_MUST_NOT_LEAK_7712';
    const sub = await seedSubmission();
    const { logger, entries } = makeCapturingLogger();
    const registry = createRunnerRegistry();
    registry.register({
      id: 'node-crud',
      run: () => Promise.resolve({ outcome: 'completed', report: makeReport(), findings: [] }),
    });

    const handler = createRunnerHandler({
      db,
      registry,
      github: makeFakeGithub(tokenCanary),
      sandboxRoot,
      logger,
      fetchAndExtractSubmission: async (opts) => {
        await opts.tokenProvider.getInstallationToken(opts.installationId);
        return makeOkFetcher()(opts);
      },
    });

    await processSubmission({ db, handler, logger }, { submissionId: sub.id });

    const serializedLogs = JSON.stringify(entries);
    expect(serializedLogs).not.toContain(tokenCanary);

    const run = await db.gradingRun.findFirstOrThrow({ where: { submissionId: sub.id } });
    expect(JSON.stringify(run)).not.toContain(tokenCanary);
  });

  it('keeps workspace paths inside SANDBOX_ROOT and rejects hostile non-UUID ids', async () => {
    const { logger } = makeCapturingLogger();
    const registry = createRunnerRegistry();
    const handler = createRunnerHandler({
      db,
      registry,
      github: makeFakeGithub(),
      sandboxRoot,
      logger,
    });

    const res = await handler({
      submissionId: '../../etc/passwd',
      runId: '../escape',
      signal: new AbortController().signal,
    });
    expect(res).toEqual({ outcome: 'error', failureReason: 'invalid_submission' });

    expect(() => createRunWorkspaceDir(sandboxRoot, '../../escape')).toThrow();
    const validRunId = randomUUID();
    const { realRoot, workspaceDir } = createRunWorkspaceDir(sandboxRoot, validRunId);
    expect(workspaceDir.startsWith(`${realRoot}/`)).toBe(true);
    rmSync(workspaceDir, { recursive: true, force: true });
  });

  it('invokes runner.analyze before cleanup, persists quality, and scores all categories', async () => {
    const sub = await seedSubmission();
    const { logger } = makeCapturingLogger();
    const registry = createRunnerRegistry();
    let workspaceExistedDuringAnalyze = false;

    const runner: ChallengeRunner = {
      id: 'node-crud',
      run: () =>
        Promise.resolve({
          outcome: 'completed',
          report: makeReport(),
          findings: [],
        }),
      analyze: (ctx) => {
        workspaceExistedDuringAnalyze = existsSync(ctx.workspaceDir);
        return Promise.resolve({
          lint: { errorCount: 1, warningCount: 0, findings: ['index.js:1 (no-eval): eval'] },
          complexity: { maxComplexity: 0, averageComplexity: 0, highComplexityFiles: [] },
          hygiene: {
            hasNodeModules: false,
            hasEnvFile: false,
            potentialSecretsCount: 0,
            findings: [],
          },
          documentation: { hasReadme: true, hasSetupInstructions: true, findings: [] },
        });
      },
    };
    registry.register(runner);

    const handler = createRunnerHandler({
      db,
      registry,
      github: makeFakeGithub(),
      sandboxRoot,
      logger,
      fetchAndExtractSubmission: makeOkFetcher(),
    });

    await processSubmission({ db, handler, logger }, { submissionId: sub.id });

    expect(workspaceExistedDuringAnalyze).toBe(true);

    const run = await db.gradingRun.findFirstOrThrow({ where: { submissionId: sub.id } });
    const result = await db.result.findUniqueOrThrow({ where: { runId: run.id } });
    const storedQuality = result.quality as Record<string, unknown>;
    expect(storedQuality.lint).toEqual({
      errorCount: 1,
      warningCount: 0,
      findings: ['index.js:1 (no-eval): eval'],
    });
    expect(storedQuality.documentation).toEqual({
      hasReadme: true,
      hasSetupInstructions: true,
      findings: [],
    });

    const breakdown = result.scoreBreakdown as {
      partial: boolean;
      unmeasured: string[];
      categories: {
        quality: { status: string; score: number };
        documentation: { status: string; score: number };
      };
    };
    expect(breakdown.partial).toBe(false);
    expect(breakdown.unmeasured).toEqual([]);
    expect(breakdown.categories.quality.status).toBe('measured');
    expect(breakdown.categories.quality.score).toBe(90);
    expect(breakdown.categories.documentation.status).toBe('measured');
    expect(breakdown.categories.documentation.score).toBe(100);
  });

  it('logs and records degraded quality without failing the run when runner.analyze throws', async () => {
    const sub = await seedSubmission();
    const { logger, entries } = makeCapturingLogger();
    const registry = createRunnerRegistry();

    const runner: ChallengeRunner = {
      id: 'node-crud',
      run: () =>
        Promise.resolve({
          outcome: 'completed',
          report: makeReport(),
          findings: [],
        }),
      analyze: () => Promise.reject(new Error('eslint crashed')),
    };
    registry.register(runner);

    const handler = createRunnerHandler({
      db,
      registry,
      github: makeFakeGithub(),
      sandboxRoot,
      logger,
      fetchAndExtractSubmission: makeOkFetcher(),
    });

    await processSubmission({ db, handler, logger }, { submissionId: sub.id });

    const updatedSub = await db.submission.findUniqueOrThrow({ where: { id: sub.id } });
    expect(updatedSub.status).toBe('completed');

    const run = await db.gradingRun.findFirstOrThrow({ where: { submissionId: sub.id } });
    const result = await db.result.findUniqueOrThrow({ where: { runId: run.id } });
    const storedQuality = result.quality as {
      lint: { findings: string[] };
      documentation: { hasReadme: boolean; findings: string[] };
    };
    expect(storedQuality.lint.findings).toEqual(['Static quality analysis failed']);
    expect(storedQuality.documentation.hasReadme).toBe(false);

    const errorLogs = entries.filter((e) => e.level === 'error');
    expect(errorLogs.some((e) => e.obj.submissionId === sub.id && e.obj.runId === run.id)).toBe(
      true,
    );
  });
});
