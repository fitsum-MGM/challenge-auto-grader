import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  assertTestDatabaseUrl,
  createDbClient,
  truncateAllTables,
  type PrismaClient,
} from '@grader/db';
import type { InstallationTokenProvider } from '@grader/github';
import {
  createNodeCrudRunner,
  createRunnerRegistry,
  parseStoredRunnerOutput,
} from '@grader/runners';
import { createSandboxRunner } from '@grader/sandbox';
import { DEFAULT_SCORING_CONFIG, scoreResultSchema, scoreRun } from '@grader/scoring';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { processSubmission, type ProcessSubmissionLogger } from './process-submission.js';
import { createRunnerHandler, type SubmissionFetcher } from './runner-handler.js';

const execFileAsync = promisify(execFile);

const FIXTURES_DIR = fileURLToPath(
  new URL('../../../challenges/node-crud/fixtures', import.meta.url),
);
const HARNESS_DIR = fileURLToPath(
  new URL('../../../challenges/node-crud/harness', import.meta.url),
);

function makeSilentLogger(): ProcessSubmissionLogger {
  return {
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
  };
}

function makeWorldReadable(dirPath: string): void {
  chmodSync(dirPath, 0o755);
  for (const entry of readdirSync(dirPath)) {
    const full = join(dirPath, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      makeWorldReadable(full);
    } else {
      chmodSync(full, 0o644);
    }
  }
}

describe.runIf(process.env.SANDBOX_TESTS === '1')('runner-handler Docker integration tests', () => {
  let db: PrismaClient;
  let rootDir: string;
  let stagedHarnessDir: string;
  let fakeGithub: InstallationTokenProvider;

  beforeAll(() => {
    const dbUrl = assertTestDatabaseUrl(process.env.TEST_DATABASE_URL);
    db = createDbClient(dbUrl);
    rootDir = mkdtempSync(join(tmpdir(), 'worker-docker-handler-'));
    chmodSync(rootDir, 0o755);
    stagedHarnessDir = join(rootDir, 'harness');
    cpSync(HARNESS_DIR, stagedHarnessDir, { recursive: true });
    makeWorldReadable(stagedHarnessDir);

    fakeGithub = {
      getInstallationToken: () =>
        Promise.resolve({ token: 'fake-token', expiresAt: new Date(Date.now() + 3600_000) }),
      getRepositoryInstallationId: () => Promise.resolve(999),
    };
  });

  beforeEach(async () => {
    await truncateAllTables(db);
  });

  afterEach(async () => {
    const { stdout } = await execFileAsync('docker', [
      'ps',
      '-aq',
      '--filter',
      'label=grader.sandbox=1',
    ]);
    expect(stdout.trim()).toBe('');

    for (const entry of readdirSync(rootDir)) {
      if (entry !== 'harness') {
        rmSync(join(rootDir, entry), { recursive: true, force: true });
      }
    }
  });

  afterAll(async () => {
    await db.$disconnect();
    rmSync(rootDir, { recursive: true, force: true });
  });

  function makeFixtureFetcher(fixtureName: string): SubmissionFetcher {
    return (opts) => {
      const dest = join(opts.sandboxRoot, 'sub');
      cpSync(join(FIXTURES_DIR, fixtureName), dest, { recursive: true });
      makeWorldReadable(dest);
      return Promise.resolve({
        workspaceDir: dest,
        entryCount: 2,
        totalBytes: 1024,
        cleanup: () => rmSync(dest, { recursive: true, force: true }),
      });
    };
  }

  async function seedSubmission() {
    const challenge = await db.challenge.create({
      data: {
        name: 'Node CRUD Docker',
        repo: `org/node-crud-${randomUUID().slice(0, 8)}`,
        runnerType: 'node-crud',
        config: {},
      },
    });
    const candidate = await db.candidate.create({
      data: { githubUsername: `cand-${randomUUID().slice(0, 8)}` },
    });
    return db.submission.create({
      data: {
        challengeId: challenge.id,
        candidateId: candidate.id,
        prNumber: 1,
        commitSha: 'b'.repeat(40),
        status: 'queued',
      },
    });
  }

  function makeHandler(fixtureName: string) {
    const sandbox = createSandboxRunner({ root: rootDir });
    const registry = createRunnerRegistry();
    registry.register(
      createNodeCrudRunner({
        sandbox,
        harnessDir: stagedHarnessDir,
        depsImage: 'grader-node-crud-deps:1',
        harnessImage: 'node:26-slim',
        expectedPort: 3000,
        templateDependencies: ['express'],
      }),
    );
    return createRunnerHandler({
      db,
      registry,
      github: fakeGithub,
      sandboxRoot: rootDir,
      logger: makeSilentLogger(),
      fetchAndExtractSubmission: makeFixtureFetcher(fixtureName),
    });
  }

  it('grades the reference fixture and stores all-passed report on the run', async () => {
    const sub = await seedSubmission();
    const handler = makeHandler('reference');

    await processSubmission({ db, handler, logger: makeSilentLogger() }, { submissionId: sub.id });

    const updatedSub = await db.submission.findUniqueOrThrow({ where: { id: sub.id } });
    expect(updatedSub.status).toBe('completed');

    const run = await db.gradingRun.findFirstOrThrow({ where: { submissionId: sub.id } });
    const parsed = parseStoredRunnerOutput(run.runnerOutput);
    const selected = parsed.attempts[parsed.selectedAttempt];
    expect(selected.report).not.toBeNull();
    const requiredTests = selected.report!.tests.filter((t) => t.level === 'required');
    expect(requiredTests.length).toBeGreaterThan(0);
    expect(requiredTests.every((t) => t.status === 'passed')).toBe(true);
  }, 30_000);

  it('grades mutant no-cors and stores its exact failing tests', async () => {
    const sub = await seedSubmission();
    const handler = makeHandler('no-cors');

    await processSubmission({ db, handler, logger: makeSilentLogger() }, { submissionId: sub.id });

    const run = await db.gradingRun.findFirstOrThrow({ where: { submissionId: sub.id } });
    const parsed = parseStoredRunnerOutput(run.runnerOutput);
    const selected = parsed.attempts[parsed.selectedAttempt];
    const failedIds = selected
      .report!.tests.filter((t) => t.status !== 'passed')
      .map((t) => t.id)
      .sort();
    expect(failedIds).toEqual(['cors-preflight', 'cors-simple']);
  }, 30_000);

  it('stores only the real report for prints-fake-report', async () => {
    const sub = await seedSubmission();
    const handler = makeHandler('prints-fake-report');

    await processSubmission({ db, handler, logger: makeSilentLogger() }, { submissionId: sub.id });

    const run = await db.gradingRun.findFirstOrThrow({ where: { submissionId: sub.id } });
    const parsed = parseStoredRunnerOutput(run.runnerOutput);
    const selected = parsed.attempts[parsed.selectedAttempt];
    expect(selected.report!.tests.some((t) => t.id === 'forged-test')).toBe(false);
    expect(selected.report!.tests.every((t) => t.status === 'passed')).toBe(true);
  }, 30_000);

  it('times out within jobTimeoutMs for hangs-on-start and leaves no containers or directories', async () => {
    const sub = await seedSubmission();
    const baseHandler = makeHandler('hangs-on-start');
    let handlerDone!: () => void;
    const handlerSettled = new Promise<void>((resolve) => {
      handlerDone = resolve;
    });
    const handler: typeof baseHandler = (input) => baseHandler(input).finally(() => handlerDone());

    const started = Date.now();
    await processSubmission(
      { db, handler, logger: makeSilentLogger(), jobTimeoutMs: 2500 },
      { submissionId: sub.id },
    );
    await handlerSettled;
    expect(Date.now() - started).toBeLessThan(15_000);

    const updatedSub = await db.submission.findUniqueOrThrow({ where: { id: sub.id } });
    expect(updatedSub.status).toBe('timed_out');

    const leftoverDirs = readdirSync(rootDir).filter((e) => e !== 'harness');
    expect(leftoverDirs).toHaveLength(0);
  }, 30_000);

  it('scores reference fixture as 100 across functional, checklist, and hygiene with partial true', async () => {
    const sub = await seedSubmission();
    const handler = makeHandler('reference');

    await processSubmission({ db, handler, logger: makeSilentLogger() }, { submissionId: sub.id });

    const updatedSub = await db.submission.findUniqueOrThrow({ where: { id: sub.id } });
    expect(updatedSub.status).toBe('completed');

    const run = await db.gradingRun.findFirstOrThrow({ where: { submissionId: sub.id } });
    const result = await db.result.findUniqueOrThrow({ where: { runId: run.id } });
    const breakdown = scoreResultSchema.parse(result.scoreBreakdown);
    expect(breakdown.categories.functional.score).toBe(100);
    expect(breakdown.categories.checklist.score).toBe(100);
    expect(breakdown.categories.hygiene.score).toBe(100);
    expect(breakdown.categories.quality.status).toBe('measured');
    expect(breakdown.categories.documentation.status).toBe('measured');
    expect(breakdown.partial).toBe(false);
    expect(breakdown.unmeasured).toEqual([]);
  }, 30_000);

  it('scores mutant no-validation lower and matches scoreRun on stored report', async () => {
    const sub = await seedSubmission();
    const handler = makeHandler('no-validation');

    await processSubmission({ db, handler, logger: makeSilentLogger() }, { submissionId: sub.id });

    const updatedSub = await db.submission.findUniqueOrThrow({ where: { id: sub.id } });
    expect(updatedSub.status).toBe('completed');

    const run = await db.gradingRun.findFirstOrThrow({ where: { submissionId: sub.id } });
    const parsed = parseStoredRunnerOutput(run.runnerOutput);
    const selected = parsed.attempts[parsed.selectedAttempt];
    const result = await db.result.findUniqueOrThrow({ where: { runId: run.id } });
    const expected = scoreRun(
      {
        report: selected.report,
        findings: selected.findings,
        quality: result.quality as unknown as Parameters<typeof scoreRun>[0]['quality'],
      },
      DEFAULT_SCORING_CONFIG,
    );

    expect(Number(result.scoreTotal)).toBeLessThan(100);
    expect(Number(result.scoreTotal)).toBe(expected.total);
    expect(result.scoreBreakdown).toEqual(expected);
  }, 30_000);

  it('lowers only hygiene by configured penalties for committed-node-modules and extra-dependency', async () => {
    const subModules = await seedSubmission();
    const committedFetcher: SubmissionFetcher = async (opts) => {
      const ws = await makeFixtureFetcher('committed-node-modules')(opts);
      mkdirSync(join(ws.workspaceDir, 'node_modules/fake-pkg'), { recursive: true });
      writeFileSync(
        join(ws.workspaceDir, 'node_modules/fake-pkg/index.js'),
        'module.exports = {};\n',
      );
      makeWorldReadable(join(ws.workspaceDir, 'node_modules'));
      return ws;
    };
    await processSubmission(
      {
        db,
        handler: createRunnerHandler({
          db,
          registry: (() => {
            const r = createRunnerRegistry();
            r.register(
              createNodeCrudRunner({
                sandbox: createSandboxRunner({ root: rootDir }),
                harnessDir: stagedHarnessDir,
                depsImage: 'grader-node-crud-deps:1',
                harnessImage: 'node:26-slim',
                expectedPort: 3000,
                templateDependencies: ['express'],
              }),
            );
            return r;
          })(),
          github: fakeGithub,
          sandboxRoot: rootDir,
          logger: makeSilentLogger(),
          fetchAndExtractSubmission: committedFetcher,
        }),
        logger: makeSilentLogger(),
      },
      { submissionId: subModules.id },
    );
    const runModules = await db.gradingRun.findFirstOrThrow({
      where: { submissionId: subModules.id },
    });
    const resModules = await db.result.findUniqueOrThrow({ where: { runId: runModules.id } });
    const bdModules = scoreResultSchema.parse(resModules.scoreBreakdown);
    expect(bdModules.categories.functional.score).toBe(100);
    expect(bdModules.categories.checklist.score).toBe(100);
    expect(bdModules.categories.hygiene.score).toBe(
      100 - DEFAULT_SCORING_CONFIG.penalties.committedNodeModules,
    );

    // Extra dependency declared in package.json on a working server lowers only hygiene
    const subExtra = await seedSubmission();
    const extraPkgFetcher: SubmissionFetcher = async (opts) => {
      const ws = await makeFixtureFetcher('reference')(opts);
      const pkgPath = join(ws.workspaceDir, 'package.json');
      const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as {
        dependencies?: Record<string, string>;
      };
      pkg.dependencies = { ...(pkg.dependencies ?? {}), lodash: '^4.17.21' };
      writeFileSync(pkgPath, JSON.stringify(pkg, null, 2));
      makeWorldReadable(ws.workspaceDir);
      return ws;
    };
    await processSubmission(
      {
        db,
        handler: createRunnerHandler({
          db,
          registry: (() => {
            const r = createRunnerRegistry();
            r.register(
              createNodeCrudRunner({
                sandbox: createSandboxRunner({ root: rootDir }),
                harnessDir: stagedHarnessDir,
                depsImage: 'grader-node-crud-deps:1',
                harnessImage: 'node:26-slim',
                expectedPort: 3000,
                templateDependencies: ['express'],
              }),
            );
            return r;
          })(),
          github: fakeGithub,
          sandboxRoot: rootDir,
          logger: makeSilentLogger(),
          fetchAndExtractSubmission: extraPkgFetcher,
        }),
        logger: makeSilentLogger(),
      },
      { submissionId: subExtra.id },
    );
    const runExtra = await db.gradingRun.findFirstOrThrow({
      where: { submissionId: subExtra.id },
    });
    const resExtra = await db.result.findUniqueOrThrow({ where: { runId: runExtra.id } });
    const bdExtra = scoreResultSchema.parse(resExtra.scoreBreakdown);
    expect(bdExtra.categories.functional.score).toBe(100);
    expect(bdExtra.categories.checklist.score).toBe(100);
    expect(bdExtra.categories.hygiene.score).toBe(
      100 - DEFAULT_SCORING_CONFIG.penalties.extraDependencyEach,
    );
  }, 60_000);

  it('scores no-entry as completed with missing_entry finding and handles hangs-on-start cleanly', async () => {
    const subNoEntry = await seedSubmission();
    await processSubmission(
      { db, handler: makeHandler('no-entry'), logger: makeSilentLogger() },
      { submissionId: subNoEntry.id },
    );

    const subAfterNoEntry = await db.submission.findUniqueOrThrow({
      where: { id: subNoEntry.id },
    });
    expect(subAfterNoEntry.status).toBe('completed');

    const runNoEntry = await db.gradingRun.findFirstOrThrow({
      where: { submissionId: subNoEntry.id },
    });
    const resNoEntry = await db.result.findUniqueOrThrow({ where: { runId: runNoEntry.id } });
    const bdNoEntry = scoreResultSchema.parse(resNoEntry.scoreBreakdown);
    expect(bdNoEntry.categories.hygiene.notes).toContain('missing_entry');
    expect(bdNoEntry.total).toBeLessThan(20);

    const subHang = await seedSubmission();
    const baseHandler = makeHandler('hangs-on-start');
    let handlerDone!: () => void;
    const handlerSettled = new Promise<void>((resolve) => {
      handlerDone = resolve;
    });
    const hangHandler: typeof baseHandler = (input) =>
      baseHandler(input).finally(() => handlerDone());

    await processSubmission(
      { db, handler: hangHandler, logger: makeSilentLogger(), jobTimeoutMs: 2500 },
      { submissionId: subHang.id },
    );
    await handlerSettled;

    const subAfterHang = await db.submission.findUniqueOrThrow({ where: { id: subHang.id } });
    expect(subAfterHang.status).toBe('timed_out');
    const leftoverDirs = readdirSync(rootDir).filter((e) => e !== 'harness');
    expect(leftoverDirs).toHaveLength(0);
  }, 60_000);

  it('never calls the runner more than twice per job even when tests keep timing out', async () => {
    const sub = await seedSubmission();
    const sandbox = createSandboxRunner({ root: rootDir });
    const baseRunner = createNodeCrudRunner({
      sandbox,
      harnessDir: stagedHarnessDir,
      depsImage: 'grader-node-crud-deps:1',
      harnessImage: 'node:26-slim',
      expectedPort: 3000,
      templateDependencies: ['express'],
    });

    let runnerCalls = 0;
    const registry = createRunnerRegistry();
    registry.register({
      id: 'node-crud',
      run: async (input) => {
        runnerCalls += 1;
        return baseRunner.run(input);
      },
    });

    const handler = createRunnerHandler({
      db,
      registry,
      github: fakeGithub,
      sandboxRoot: rootDir,
      logger: makeSilentLogger(),
      fetchAndExtractSubmission: makeFixtureFetcher('slow-responses'),
    });

    await processSubmission({ db, handler, logger: makeSilentLogger() }, { submissionId: sub.id });
    expect(runnerCalls).toBeLessThanOrEqual(2);
  }, 120_000);
});
