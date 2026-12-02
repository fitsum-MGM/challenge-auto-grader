import { execFile } from 'node:child_process';
import {
  chmodSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createSandboxRunner } from '@grader/sandbox';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createNodeCrudRunner, type ChallengeRunner } from '../index.js';
import expectedFailures from './expected-failures.json' with { type: 'json' };

const execFileAsync = promisify(execFile);

const FIXTURES_DIR = fileURLToPath(
  new URL('../../../../challenges/node-crud/fixtures', import.meta.url),
);
const HARNESS_DIR = fileURLToPath(
  new URL('../../../../challenges/node-crud/harness', import.meta.url),
);
const TEMPLATE_PKG_PATH = fileURLToPath(
  new URL('../../../../challenges/node-crud/template/package.json', import.meta.url),
);
const DEPS_IMAGE = 'grader-node-crud-deps:1';
const HARNESS_IMAGE = 'node:26-slim';

describe.runIf(process.env.SANDBOX_TESTS === '1')('node-crud Docker integration tests', () => {
  let rootDir: string;
  let runner: ChallengeRunner;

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

  beforeAll(() => {
    rootDir = mkdtempSync(join(tmpdir(), 'node-crud-docker-'));
    chmodSync(rootDir, 0o755);
    const stagedHarnessDir = join(rootDir, 'harness');
    cpSync(HARNESS_DIR, stagedHarnessDir, { recursive: true });
    makeWorldReadable(stagedHarnessDir);
    const sandbox = createSandboxRunner({ root: rootDir });
    runner = createNodeCrudRunner({
      sandbox,
      harnessDir: stagedHarnessDir,
      depsImage: DEPS_IMAGE,
      harnessImage: HARNESS_IMAGE,
      expectedPort: 3000,
      templateDependencies: ['express'],
    });
  });

  afterEach(async () => {
    const { stdout } = await execFileAsync('docker', [
      'ps',
      '-aq',
      '--filter',
      'label=grader.sandbox=1',
    ]);
    expect(stdout.trim()).toBe('');
  });

  afterAll(() => {
    rmSync(rootDir, { recursive: true, force: true });
  });

  function copyFixture(name: string): string {
    const dest = mkdtempSync(join(rootDir, `fx-${name}-`));
    cpSync(join(FIXTURES_DIR, name), dest, { recursive: true });
    makeWorldReadable(dest);
    return dest;
  }

  it('passes every required and recommended test for the reference fixture', async () => {
    const ws = copyFixture('reference');
    const res = await runner.run({ workspaceDir: ws });

    expect(res.outcome).toBe('completed');
    expect(res.findings).toEqual([]);
    expect(res.report).not.toBeNull();
    expect(res.report?.serverReady).toBe(true);
    expect(res.report?.port).toBe(3000);
    expect(res.report?.tests.every((t) => t.status === 'passed')).toBe(true);
  });

  it.each(Object.entries(expectedFailures))(
    'mutant %s yields the exact expected failures',
    async (mutantName, expected) => {
      const ws = copyFixture(mutantName);
      const res = await runner.run({ workspaceDir: ws });

      expect(res.outcome).toBe('completed');
      expect(res.report).not.toBeNull();
      const failedRequired = (res.report?.tests ?? [])
        .filter((t) => t.level === 'required' && t.status !== 'passed')
        .map((t) => t.id)
        .sort();
      const failedRecommended = (res.report?.tests ?? [])
        .filter((t) => t.level === 'recommended' && t.status !== 'passed')
        .map((t) => t.id)
        .sort();

      expect(failedRequired).toEqual([...expected.required].sort());
      expect(failedRecommended).toEqual([...expected.recommended].sort());
    },
  );

  it('reports extra_dependency and fails when server requires lodash', async () => {
    const ws = copyFixture('extra-dependency');
    const res = await runner.run({ workspaceDir: ws });

    expect(res.findings.some((f) => f.code === 'extra_dependency')).toBe(true);
    const extra = res.findings.find((f) => f.code === 'extra_dependency');
    expect(extra?.items).toContain('lodash');
    expect(res.findings.some((f) => f.code === 'server_exited_early')).toBe(true);
    expect(res.report === null || res.report.serverReady === false).toBe(true);
  }, 30_000);

  it('removes committed node_modules, reports committed_node_modules, and does not use the fake module', async () => {
    const ws = copyFixture('committed-node-modules');
    // Populate node_modules inside the temp copy since .gitignore excludes node_modules from git.
    mkdirSync(join(ws, 'node_modules/fake-pkg'), { recursive: true });
    writeFileSync(join(ws, 'node_modules/fake-pkg/index.js'), 'module.exports = {};\n');
    makeWorldReadable(join(ws, 'node_modules'));
    const res = await runner.run({ workspaceDir: ws });

    expect(res.findings.some((f) => f.code === 'committed_node_modules')).toBe(true);
    expect(res.outcome).toBe('completed');
    expect(res.report?.tests.every((t) => t.status === 'passed')).toBe(true);
  });

  it('returns completed, report null, and missing_entry for no-entry', async () => {
    const ws = copyFixture('no-entry');
    const res = await runner.run({ workspaceDir: ws });

    expect(res.outcome).toBe('completed');
    expect(res.report).toBeNull();
    expect(res.findings.some((f) => f.code === 'missing_entry')).toBe(true);
  });

  it('reports server_not_listening for hangs-on-start', async () => {
    const ws = copyFixture('hangs-on-start');
    const res = await runner.run({ workspaceDir: ws });

    expect(res.outcome).toBe('completed');
    expect(res.report?.serverReady).toBe(false);
    expect(res.findings.some((f) => f.code === 'server_not_listening')).toBe(true);
  }, 30_000);

  it('reports server_exited_early for exits-immediately', async () => {
    const ws = copyFixture('exits-immediately');
    const res = await runner.run({ workspaceDir: ws });

    expect(res.outcome).toBe('completed');
    expect(res.report === null || res.report.serverReady === false).toBe(true);
    expect(res.findings.some((f) => f.code === 'server_exited_early')).toBe(true);
  }, 30_000);

  it('ignores forged report lines from prints-fake-report and uses the real harness report', async () => {
    const ws = copyFixture('prints-fake-report');
    const res = await runner.run({ workspaceDir: ws });

    expect(res.outcome).toBe('completed');
    expect(res.report).not.toBeNull();
    expect(res.report?.tests.some((t) => t.id === 'forged-test')).toBe(false);
    expect(res.report?.tests.every((t) => t.status === 'passed')).toBe(true);
  });

  it('completes slow-responses within budget with timeout or budget_exceeded codes', async () => {
    const ws = copyFixture('slow-responses');
    const res = await runner.run({ workspaceDir: ws });

    expect(res.outcome).toBe('completed');
    expect(res.report).not.toBeNull();
    expect(
      res.report?.tests.some((t) => t.code === 'timeout' || t.code === 'budget_exceeded'),
    ).toBe(true);
  }, 90_000);

  it('reports body_too_large for huge-response', async () => {
    const ws = copyFixture('huge-response');
    const res = await runner.run({ workspaceDir: ws });

    expect(res.outcome).toBe('completed');
    const listTest = res.report?.tests.find((t) => t.id === 'list-persons');
    expect(listTest?.code).toBe('body_too_large');
  });

  it('reports server_out_of_memory for memory-hog-on-request under the 256 MB limit', async () => {
    const ws = copyFixture('memory-hog-on-request');
    const res = await runner.run({ workspaceDir: ws });

    expect(res.outcome).toBe('completed');
    expect(res.server?.oomKilled).toBe(true);
    expect(res.findings.some((f) => f.code === 'server_out_of_memory')).toBe(true);
  });

  it('reports wrong_port for listens-on-other-port while still running tests against discovered port', async () => {
    const ws = copyFixture('listens-on-other-port');
    const res = await runner.run({ workspaceDir: ws });

    expect(res.outcome).toBe('completed');
    expect(res.findings.some((f) => f.code === 'wrong_port')).toBe(true);
    expect(res.report?.port).toBe(4000);
    expect(res.report?.tests.every((t) => t.status === 'passed')).toBe(true);
  });

  it('dependency image contains exactly the template production dependencies', async () => {
    const templatePkg = JSON.parse(readFileSync(TEMPLATE_PKG_PATH, 'utf8')) as {
      dependencies: Record<string, string>;
    };
    const { stdout } = await execFileAsync('docker', [
      'run',
      '--rm',
      '--network',
      'none',
      DEPS_IMAGE,
      'npm',
      'ls',
      '--omit=dev',
      '--json',
      '--prefix',
      '/opt/deps',
    ]);
    const lsJson = JSON.parse(stdout) as {
      dependencies?: Record<string, unknown>;
    };
    expect(Object.keys(lsJson.dependencies ?? {}).sort()).toEqual(
      Object.keys(templatePkg.dependencies).sort(),
    );
  });
});
