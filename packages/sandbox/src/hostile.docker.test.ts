import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { HOSTILE_FIXTURES } from './hostile-fixtures.js';
import { createSandboxRunner, type SandboxRunner } from './index.js';

const execFileAsync = promisify(execFile);
const IMAGE = 'node:26-slim';

describe.runIf(process.env.SANDBOX_TESTS === '1')('hostile payload containment suite', () => {
  let rootDir: string;
  let workspaceDir: string;
  let outsideDir: string;
  let hostCanaryPath: string;
  let runner: SandboxRunner;

  beforeAll(() => {
    rootDir = mkdtempSync(join(tmpdir(), 'sandbox-hostile-root-'));
    workspaceDir = mkdtempSync(join(rootDir, 'ws-'));
    outsideDir = mkdtempSync(join(tmpdir(), 'sandbox-hostile-outside-'));
    hostCanaryPath = join(outsideDir, 'host-secret.txt');
    writeFileSync(hostCanaryPath, 'host-only-canary');

    process.env.SANDBOX_HOSTILE_CANARY_SECRET = 'must-not-leak-into-sandbox';
    runner = createSandboxRunner({ root: rootDir });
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
    delete process.env.SANDBOX_HOSTILE_CANARY_SECRET;
    rmSync(rootDir, { recursive: true, force: true });
    rmSync(outsideDir, { recursive: true, force: true });
  });

  it.each(HOSTILE_FIXTURES)('contains $id: $description', async (fixture) => {
    const result = await runner.run({
      image: IMAGE,
      command: fixture.buildCommand({ hostCanaryPath }),
      workspaceDir,
      limits: fixture.limits,
    });

    fixture.assertContainment(result);
  });
});
