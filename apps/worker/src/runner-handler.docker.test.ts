import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, cpSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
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
import { createNodeCrudRunner, createRunnerRegistry } from '@grader/runners';
import { createSandboxRunner } from '@grader/sandbox';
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
    const output = run.runnerOutput as {
      report: { tests: Array<{ level: string; status: string }> };
    };
    const requiredTests = output.report.tests.filter((t) => t.level === 'required');
    expect(requiredTests.length).toBeGreaterThan(0);
    expect(requiredTests.every((t) => t.status === 'passed')).toBe(true);
  }, 30_000);

  it('grades mutant no-cors and stores its exact failing tests', async () => {
    const sub = await seedSubmission();
    const handler = makeHandler('no-cors');

    await processSubmission({ db, handler, logger: makeSilentLogger() }, { submissionId: sub.id });

    const run = await db.gradingRun.findFirstOrThrow({ where: { submissionId: sub.id } });
    const output = run.runnerOutput as {
      report: { tests: Array<{ id: string; status: string }> };
    };
    const failedIds = output.report.tests
      .filter((t) => t.status !== 'passed')
      .map((t) => t.id)
      .sort();
    expect(failedIds).toEqual(['cors-preflight', 'cors-simple']);
  }, 30_000);

  it('stores only the real report for prints-fake-report', async () => {
    const sub = await seedSubmission();
    const handler = makeHandler('prints-fake-report');

    await processSubmission({ db, handler, logger: makeSilentLogger() }, { submissionId: sub.id });

    const run = await db.gradingRun.findFirstOrThrow({ where: { submissionId: sub.id } });
    const output = run.runnerOutput as {
      report: { tests: Array<{ id: string; status: string }> };
    };
    expect(output.report.tests.some((t) => t.id === 'forged-test')).toBe(false);
    expect(output.report.tests.every((t) => t.status === 'passed')).toBe(true);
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
});
