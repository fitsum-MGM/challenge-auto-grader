import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  assertTestDatabaseUrl,
  createDbClient,
  runSeed,
  truncateAllTables,
  type Prisma,
  type PrismaClient,
} from '@grader/db';
import type { InstallationTokenProvider } from '@grader/github';
import {
  createRunnerRegistry,
  parseStoredRunnerOutput,
  type HarnessReport,
  type RunnerResult,
} from '@grader/runners';
import { DEFAULT_SCORING_CONFIG, scoreResultSchema, scoreRun } from '@grader/scoring';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { SubmissionHandler } from './handler.js';
import { processSubmission, type ProcessSubmissionLogger } from './process-submission.js';
import { createRunnerHandler, type SubmissionFetcher } from './runner-handler.js';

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
        requirement: 'REQ-1',
        level: 'required',
        status: 'passed',
        durationMs: 5,
      },
      {
        id: 'create-person',
        requirement: 'REQ-2',
        level: 'recommended',
        status: 'passed',
        durationMs: 8,
      },
    ],
    ...overrides,
  };
}

function makeFakeGithub(secretToken = 'ghs_secret_token_canary_8822'): InstallationTokenProvider {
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

describe('worker scoring and persistence', () => {
  let db: PrismaClient;
  let sandboxRoot: string;

  beforeAll(() => {
    const dbUrl = assertTestDatabaseUrl(process.env.TEST_DATABASE_URL);
    db = createDbClient(dbUrl);
    sandboxRoot = mkdtempSync(join(tmpdir(), 'worker-scoring-'));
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

  async function seedSubmission(config: Prisma.InputJsonValue = {}) {
    const challenge = await db.challenge.create({
      data: {
        name: 'Scoring Test Challenge',
        repo: `org/repo-${randomUUID().slice(0, 8)}`,
        runnerType: 'node-crud',
        config,
      },
    });
    const candidate = await db.candidate.create({
      data: { githubUsername: `user-${randomUUID().slice(0, 8)}` },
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
    return { challenge, candidate, submission };
  }

  function makeHandlerForRunner(
    runFn: (input: { workspaceDir: string; signal?: AbortSignal }) => Promise<RunnerResult>,
    logger: ProcessSubmissionLogger,
    github = makeFakeGithub(),
  ): SubmissionHandler {
    const registry = createRunnerRegistry();
    registry.register({
      id: 'node-crud',
      run: runFn,
    });
    return createRunnerHandler({
      db,
      registry,
      github,
      sandboxRoot,
      logger,
      fetchAndExtractSubmission: makeOkFetcher(),
    });
  }

  it('stores exactly one result row matching scoreRun and completes run and submission', async () => {
    const { submission } = await seedSubmission();
    const { logger } = makeCapturingLogger();
    const report = makeReport();
    const findings = [
      { code: 'extra_dependency' as const, level: 'warning' as const, items: ['lodash'] },
    ];
    const handler = makeHandlerForRunner(
      () =>
        Promise.resolve({
          outcome: 'completed',
          report,
          findings,
          server: { exitedEarly: false, exitCode: 0, oomKilled: false },
        }),
      logger,
    );

    const outcome = await processSubmission(
      { db, handler, logger },
      { submissionId: submission.id },
    );
    expect(outcome).toBe('processed');

    const expectedScore = scoreRun({ report, findings }, DEFAULT_SCORING_CONFIG);

    const updatedSub = await db.submission.findUniqueOrThrow({ where: { id: submission.id } });
    expect(updatedSub.status).toBe('completed');

    const run = await db.gradingRun.findFirstOrThrow({ where: { submissionId: submission.id } });
    expect(run.status).toBe('completed');

    const results = await db.result.findMany({ where: { runId: run.id } });
    expect(results).toHaveLength(1);
    expect(Number(results[0].scoreTotal)).toBe(expectedScore.total);
    expect(results[0].testsPassed).toBe(expectedScore.tests.passed);
    expect(results[0].testsTotal).toBe(expectedScore.tests.total);
    expect(results[0].logReference).toBeNull();
    expect(scoreResultSchema.safeParse(results[0].scoreBreakdown).success).toBe(true);
    expect(results[0].scoreBreakdown).toEqual(expectedScore);
  });

  it('ends unscorable runner_error, timed_out, harness_failed, and null report without missing_entry with no result row', async () => {
    const { logger } = makeCapturingLogger();
    const cases: Array<{
      runnerResult: RunnerResult;
      expectedStatus: 'error' | 'timed_out';
      expectedReason: string;
    }> = [
      {
        runnerResult: { outcome: 'error', report: null, findings: [] },
        expectedStatus: 'error',
        expectedReason: 'unscorable_runner_error',
      },
      {
        runnerResult: { outcome: 'timed_out', report: null, findings: [] },
        expectedStatus: 'timed_out',
        expectedReason: 'unscorable_runner_timeout',
      },
      {
        runnerResult: {
          outcome: 'completed',
          report: null,
          findings: [{ code: 'harness_failed', level: 'error' }],
        },
        expectedStatus: 'error',
        expectedReason: 'unscorable_harness_failed',
      },
      {
        runnerResult: { outcome: 'completed', report: null, findings: [] },
        expectedStatus: 'error',
        expectedReason: 'unscorable_no_report',
      },
    ];

    for (const c of cases) {
      const { submission } = await seedSubmission();
      const handler = makeHandlerForRunner(() => Promise.resolve(c.runnerResult), logger);
      await processSubmission({ db, handler, logger }, { submissionId: submission.id });

      const updatedSub = await db.submission.findUniqueOrThrow({ where: { id: submission.id } });
      expect(updatedSub.status).toBe(c.expectedStatus);

      const run = await db.gradingRun.findFirstOrThrow({ where: { submissionId: submission.id } });
      expect(run.status).toBe(c.expectedStatus);
      expect(run.failureReason).toBe(c.expectedReason);

      const resultCount = await db.result.count({ where: { runId: run.id } });
      expect(resultCount).toBe(0);
    }
  });

  it('scores a null report with missing_entry and ends completed', async () => {
    const { submission } = await seedSubmission();
    const { logger } = makeCapturingLogger();
    const findings = [{ code: 'missing_entry' as const, level: 'error' as const }];
    const handler = makeHandlerForRunner(
      () => Promise.resolve({ outcome: 'completed', report: null, findings }),
      logger,
    );

    await processSubmission({ db, handler, logger }, { submissionId: submission.id });

    const updatedSub = await db.submission.findUniqueOrThrow({ where: { id: submission.id } });
    expect(updatedSub.status).toBe('completed');

    const run = await db.gradingRun.findFirstOrThrow({ where: { submissionId: submission.id } });
    expect(run.status).toBe('completed');

    const result = await db.result.findUniqueOrThrow({ where: { runId: run.id } });
    const expected = scoreRun({ report: null, findings }, DEFAULT_SCORING_CONFIG);
    expect(Number(result.scoreTotal)).toBe(expected.total);
    expect(result.scoreBreakdown).toEqual(expected);
  });

  it('ends error with invalid_scoring_config for invalid challenge.config.scoring and defaults when missing', async () => {
    const { submission: badSub, challenge: badChallenge } = await seedSubmission({
      scoring: {
        version: 1,
        weights: { functional: 10, quality: 10, checklist: 10, hygiene: 10, documentation: 10 },
      },
    });
    const { submission: defaultSub } = await seedSubmission({});
    const { logger, entries } = makeCapturingLogger();

    let runnerCalls = 0;
    const handler = makeHandlerForRunner(() => {
      runnerCalls += 1;
      return Promise.resolve({ outcome: 'completed', report: makeReport(), findings: [] });
    }, logger);

    await processSubmission({ db, handler, logger }, { submissionId: badSub.id });
    expect(runnerCalls).toBe(0);

    const badRun = await db.gradingRun.findFirstOrThrow({ where: { submissionId: badSub.id } });
    expect(badRun.status).toBe('error');
    expect(badRun.failureReason).toBe('invalid_scoring_config');
    expect(await db.result.count({ where: { runId: badRun.id } })).toBe(0);

    const warnLogs = entries.filter(
      (e) => e.level === 'warn' && e.obj.challengeId === badChallenge.id,
    );
    expect(warnLogs).toHaveLength(1);
    expect(Object.keys(warnLogs[0].obj)).toEqual(['challengeId']);

    await processSubmission({ db, handler, logger }, { submissionId: defaultSub.id });
    expect(runnerCalls).toBe(1);
    const defaultRun = await db.gradingRun.findFirstOrThrow({
      where: { submissionId: defaultSub.id },
    });
    expect(defaultRun.status).toBe('completed');
    const defaultResult = await db.result.findUniqueOrThrow({ where: { runId: defaultRun.id } });
    expect(Number(defaultResult.scoreTotal)).toBe(100);
  });

  it('re-runs once on flaky failure codes, selects higher functional score, and never re-runs on status_mismatch or passing', async () => {
    const { logger } = makeCapturingLogger();

    // 1) First attempt fails with 'timeout', second passes everything -> 2 attempts, second selected
    const { submission: subRetry } = await seedSubmission();
    let callsRetry = 0;
    const retryHandler = makeHandlerForRunner(() => {
      callsRetry += 1;
      if (callsRetry === 1) {
        return Promise.resolve({
          outcome: 'completed',
          report: makeReport({
            tests: [
              {
                id: 't1',
                requirement: 'REQ-1',
                level: 'required',
                status: 'failed',
                durationMs: 10,
                code: 'timeout',
              },
            ],
          }),
          findings: [],
        });
      }
      return Promise.resolve({ outcome: 'completed', report: makeReport(), findings: [] });
    }, logger);

    await processSubmission({ db, handler: retryHandler, logger }, { submissionId: subRetry.id });
    expect(callsRetry).toBe(2);
    const retryRun = await db.gradingRun.findFirstOrThrow({ where: { submissionId: subRetry.id } });
    const parsedRetry = parseStoredRunnerOutput(retryRun.runnerOutput);
    expect(parsedRetry.attempts).toHaveLength(2);
    expect(parsedRetry.selectedAttempt).toBe(1);
    const retryResult = await db.result.findUniqueOrThrow({ where: { runId: retryRun.id } });
    expect(Number(retryResult.scoreTotal)).toBe(100);

    // 2) First attempt fails with 'status_mismatch' only -> NOT re-run
    const { submission: subMismatch } = await seedSubmission();
    let callsMismatch = 0;
    const mismatchHandler = makeHandlerForRunner(() => {
      callsMismatch += 1;
      return Promise.resolve({
        outcome: 'completed',
        report: makeReport({
          tests: [
            {
              id: 't1',
              requirement: 'REQ-1',
              level: 'required',
              status: 'failed',
              durationMs: 10,
              code: 'status_mismatch',
            },
          ],
        }),
        findings: [],
      });
    }, logger);

    await processSubmission(
      { db, handler: mismatchHandler, logger },
      { submissionId: subMismatch.id },
    );
    expect(callsMismatch).toBe(1);

    // 3) First attempt fully passing -> NOT re-run
    const { submission: subPass } = await seedSubmission();
    let callsPass = 0;
    const passHandler = makeHandlerForRunner(() => {
      callsPass += 1;
      return Promise.resolve({ outcome: 'completed', report: makeReport(), findings: [] });
    }, logger);

    await processSubmission({ db, handler: passHandler, logger }, { submissionId: subPass.id });
    expect(callsPass).toBe(1);

    // 4) Even if second attempt also has a flaky failure, never called a third time
    const { submission: subCap } = await seedSubmission();
    let callsCap = 0;
    const capHandler = makeHandlerForRunner(() => {
      callsCap += 1;
      return Promise.resolve({
        outcome: 'completed',
        report: makeReport({
          tests: [
            {
              id: 't1',
              requirement: 'REQ-1',
              level: 'required',
              status: 'error',
              durationMs: 10,
              code: 'connection_error',
            },
          ],
        }),
        findings: [],
      });
    }, logger);

    await processSubmission({ db, handler: capHandler, logger }, { submissionId: subCap.id });
    expect(callsCap).toBe(2);
  });

  it('selects the attempt with higher functional score when both fail, keeping the first on ties', async () => {
    const { logger } = makeCapturingLogger();

    // Higher score on attempt 2 (1/2 passed vs 0/2 passed)
    const { submission: subSecondBetter } = await seedSubmission();
    let calls1 = 0;
    const handler1 = makeHandlerForRunner(() => {
      calls1 += 1;
      return Promise.resolve({
        outcome: 'completed',
        report: makeReport({
          tests: [
            {
              id: 't1',
              requirement: 'REQ-1',
              level: 'required',
              status: calls1 === 1 ? 'failed' : 'passed',
              durationMs: 10,
              code: 'timeout',
            },
            {
              id: 't2',
              requirement: 'REQ-2',
              level: 'required',
              status: 'failed',
              durationMs: 10,
              code: 'status_mismatch',
            },
          ],
        }),
        findings: [],
      });
    }, logger);

    await processSubmission(
      { db, handler: handler1, logger },
      { submissionId: subSecondBetter.id },
    );
    const run1 = await db.gradingRun.findFirstOrThrow({
      where: { submissionId: subSecondBetter.id },
    });
    expect(parseStoredRunnerOutput(run1.runnerOutput).selectedAttempt).toBe(1);

    // Tie keeps the first (selectedAttempt = 0)
    const { submission: subTie } = await seedSubmission();
    let calls2 = 0;
    const handler2 = makeHandlerForRunner(() => {
      calls2 += 1;
      return Promise.resolve({
        outcome: 'completed',
        report: makeReport({
          tests: [
            {
              id: 't1',
              requirement: 'REQ-1',
              level: 'required',
              status: 'failed',
              durationMs: 10,
              code: 'timeout',
            },
          ],
        }),
        findings: calls2 === 2 ? [{ code: 'wrong_port', level: 'warning' }] : [],
      });
    }, logger);

    await processSubmission({ db, handler: handler2, logger }, { submissionId: subTie.id });
    const run2 = await db.gradingRun.findFirstOrThrow({ where: { submissionId: subTie.id } });
    const parsed2 = parseStoredRunnerOutput(run2.runnerOutput);
    expect(parsed2.attempts).toHaveLength(2);
    expect(parsed2.selectedAttempt).toBe(0);
  });

  it('stale worker: creates no result and does not touch submission if run was abandoned before transaction', async () => {
    const { submission } = await seedSubmission();
    const { logger } = makeCapturingLogger();
    const score = scoreRun({ report: makeReport(), findings: [] }, DEFAULT_SCORING_CONFIG);

    const staleHandler: SubmissionHandler = async ({ runId }) => {
      // Simulate another worker / reconciler abandoning the run while this handler was running.
      await db.gradingRun.update({
        where: { id: runId },
        data: { status: 'error', finishedAt: new Date(), failureReason: 'abandoned' },
      });
      await db.submission.update({
        where: { id: submission.id },
        data: { status: 'queued' },
      });
      return {
        outcome: 'completed',
        scored: {
          result: score,
          quality: { findings: [], server: null, attempts: 1, selectedAttempt: 0 },
        },
      };
    };

    const outcome = await processSubmission(
      { db, handler: staleHandler, logger },
      { submissionId: submission.id },
    );
    expect(outcome).toBe('skipped');
    expect(await db.result.count()).toBe(0);
    const subAfter = await db.submission.findUniqueOrThrow({ where: { id: submission.id } });
    expect(subAfter.status).toBe('queued');
  });

  it('rolls back run update when results insert fails, allowing retry to create a new run and single result', async () => {
    const { submission } = await seedSubmission();
    const { logger } = makeCapturingLogger();
    const score = scoreRun({ report: makeReport(), findings: [] }, DEFAULT_SCORING_CONFIG);

    const okHandler: SubmissionHandler = () =>
      Promise.resolve({
        outcome: 'completed',
        scored: {
          result: score,
          quality: { findings: [], server: null, attempts: 1, selectedAttempt: 0 },
        },
      });

    // Inject a failing tx.result.create on the first call via a Proxy around db
    let failInsert = true;
    const failingDb: PrismaClient = new Proxy(db, {
      get(target, prop, receiver): unknown {
        if (prop === '$transaction') {
          return <T>(fn: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> =>
            target.$transaction((tx) => {
              if (!failInsert) {
                return fn(tx);
              }
              const wrappedTx = new Proxy(tx, {
                get(txTarget, txProp, txReceiver): unknown {
                  if (txProp === 'result') {
                    return {
                      create: () => Promise.reject(new Error('Injected result insert failure')),
                    };
                  }
                  return Reflect.get(txTarget, txProp, txReceiver);
                },
              });
              return fn(wrappedTx);
            });
        }
        return Reflect.get(target, prop, receiver);
      },
    });

    await expect(
      processSubmission(
        { db: failingDb, handler: okHandler, logger },
        { submissionId: submission.id },
      ),
    ).rejects.toThrow();

    const runsAfterFail = await db.gradingRun.findMany({ where: { submissionId: submission.id } });
    expect(runsAfterFail).toHaveLength(1);
    expect(runsAfterFail[0].status).toBe('running');
    expect(await db.result.count({ where: { runId: runsAfterFail[0].id } })).toBe(0);

    // Retry with real db recovers the stalled run and creates a new run + single result
    failInsert = false;
    await new Promise((r) => setTimeout(r, 15));
    const retryOutcome = await processSubmission(
      { db, handler: okHandler, logger },
      { submissionId: submission.id },
    );
    expect(retryOutcome).toBe('processed');

    const runsAfterRetry = await db.gradingRun.findMany({
      where: { submissionId: submission.id },
      orderBy: { attempt: 'asc' },
    });
    expect(runsAfterRetry).toHaveLength(2);
    expect(runsAfterRetry[0].status).toBe('error');
    expect(runsAfterRetry[1].status).toBe('completed');
    expect(await db.result.count({ where: { runId: runsAfterRetry[1].id } })).toBe(1);
  });

  it('enforces results.run_id uniqueness so two results cannot exist for the same run', async () => {
    const { submission } = await seedSubmission();
    const { logger } = makeCapturingLogger();
    const handler = makeHandlerForRunner(
      () => Promise.resolve({ outcome: 'completed', report: makeReport(), findings: [] }),
      logger,
    );

    await processSubmission({ db, handler, logger }, { submissionId: submission.id });
    const run = await db.gradingRun.findFirstOrThrow({ where: { submissionId: submission.id } });
    const score = scoreRun({ report: makeReport(), findings: [] }, DEFAULT_SCORING_CONFIG);

    await expect(
      db.result.create({
        data: {
          runId: run.id,
          testsPassed: 1,
          testsTotal: 1,
          quality: {},
          scoreTotal: 100,
          scoreBreakdown: score,
          logReference: null,
        },
      }),
    ).rejects.toThrow();
  });

  it('stores V2 runner_output, reads V1 shape, and rejects oversized output with invalid_report', async () => {
    const { submission: subOversized } = await seedSubmission();
    const { logger } = makeCapturingLogger();

    const largeFindings = Array.from({ length: 130 }, () => ({
      code: 'extra_dependency' as const,
      level: 'warning' as const,
      items: Array.from({ length: 5 }, () => 'x'.repeat(214)),
    }));

    const handler = makeHandlerForRunner(
      () =>
        Promise.resolve({
          outcome: 'completed',
          report: makeReport(),
          findings: largeFindings,
        }),
      logger,
    );

    await processSubmission({ db, handler, logger }, { submissionId: subOversized.id });
    const run = await db.gradingRun.findFirstOrThrow({ where: { submissionId: subOversized.id } });
    expect(run.status).toBe('error');
    expect(run.failureReason).toBe('invalid_report');
    expect(run.runnerOutput).toBeNull();

    // Old V1 shape is still readable
    const v1AsV2 = parseStoredRunnerOutput({
      report: makeReport(),
      findings: [],
    });
    expect(v1AsV2.schemaVersion).toBe(2);
    expect(v1AsV2.attempts).toHaveLength(1);
    expect(v1AsV2.selectedAttempt).toBe(0);
  });

  it('logs counts and codes only, never report contents or tokens', async () => {
    const tokenCanary = 'ghs_CANARY_TOKEN_LOG_CHECK_5544';
    const testIdCanary = 'canary-secret-test-id-9988';
    const { submission } = await seedSubmission();
    const { logger, entries } = makeCapturingLogger();

    const handler = makeHandlerForRunner(
      () =>
        Promise.resolve({
          outcome: 'completed',
          report: makeReport({
            tests: [
              {
                id: testIdCanary,
                requirement: 'REQ-CANARY-99',
                level: 'required',
                status: 'passed',
                durationMs: 5,
              },
            ],
          }),
          findings: [],
        }),
      logger,
      makeFakeGithub(tokenCanary),
    );

    await processSubmission({ db, handler, logger }, { submissionId: submission.id });

    const serializedLogs = JSON.stringify(entries);
    expect(serializedLogs).not.toContain(tokenCanary);
    expect(serializedLogs).not.toContain(testIdCanary);
    expect(serializedLogs).not.toContain('REQ-CANARY-99');
  });

  it('runSeed is idempotent and seeded challenge config.scoring equals DEFAULT_SCORING_CONFIG', async () => {
    await runSeed(db);
    await runSeed(db);

    const challenges = await db.challenge.findMany();
    expect(challenges).toHaveLength(3);
    for (const challenge of challenges) {
      const cfg = challenge.config as { scoring?: unknown };
      expect(cfg.scoring).toEqual(DEFAULT_SCORING_CONFIG);
    }
  });
});
