import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { stageHarnessDir } from './harness-staging.js';

describe('stageHarnessDir', () => {
  const tempDirs: string[] = [];

  function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it('copies harness files into a staged directory inside sandboxRoot', () => {
    const sourceDir = makeTempDir('harness-src-');
    const sandboxRoot = makeTempDir('sandbox-root-');
    writeFileSync(join(sourceDir, 'run.js'), 'console.log("ok");\n', 'utf8');
    writeFileSync(join(sourceDir, 'harness.js'), 'module.exports = {};\n', 'utf8');

    const stagedDir = stageHarnessDir(sourceDir, sandboxRoot, 'node-crud');

    expect(stagedDir).toBe(join(realpathSync(sandboxRoot), '_harness', 'node-crud'));
    expect(readFileSync(join(stagedDir, 'run.js'), 'utf8')).toBe('console.log("ok");\n');
    expect(readFileSync(join(stagedDir, 'harness.js'), 'utf8')).toBe('module.exports = {};\n');
  });

  it('replaces an existing staged harness directory on re-staging', () => {
    const sourceDir = makeTempDir('harness-src-');
    const sandboxRoot = makeTempDir('sandbox-root-');
    writeFileSync(join(sourceDir, 'run.js'), 'v1\n', 'utf8');

    const firstDir = stageHarnessDir(sourceDir, sandboxRoot, 'node-crud');
    writeFileSync(join(firstDir, 'stale.txt'), 'old', 'utf8');

    writeFileSync(join(sourceDir, 'run.js'), 'v2\n', 'utf8');
    const secondDir = stageHarnessDir(sourceDir, sandboxRoot, 'node-crud');

    expect(secondDir).toBe(firstDir);
    expect(readFileSync(join(secondDir, 'run.js'), 'utf8')).toBe('v2\n');
    expect(existsSync(join(secondDir, 'stale.txt'))).toBe(false);
  });

  it('dereferences symlinks so staged files stay self-contained', () => {
    const sourceDir = makeTempDir('harness-src-');
    const outsideDir = makeTempDir('outside-');
    const sandboxRoot = makeTempDir('sandbox-root-');
    writeFileSync(join(outsideDir, 'lib.js'), 'export const x = 1;\n', 'utf8');
    symlinkSync(join(outsideDir, 'lib.js'), join(sourceDir, 'lib.js'));

    const stagedDir = stageHarnessDir(sourceDir, sandboxRoot, 'node-crud');

    expect(readFileSync(join(stagedDir, 'lib.js'), 'utf8')).toBe('export const x = 1;\n');
  });

  it('throws when sourceDir does not exist', () => {
    const sandboxRoot = makeTempDir('sandbox-root-');

    expect(() =>
      stageHarnessDir(join(sandboxRoot, 'missing-harness'), sandboxRoot, 'node-crud'),
    ).toThrow('Harness source directory does not exist');
  });
});
