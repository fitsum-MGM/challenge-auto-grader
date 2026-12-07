import { execFile } from 'node:child_process';
import {
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { buildDockerEnv, type SandboxLimits, type SandboxRunner } from '@grader/sandbox';
import type {
  ChallengeRunner,
  QualityResult,
  RunContext,
  RunnerInput,
  RunnerResult,
} from '../runner.js';
import { analyzeGoApiWorkspace } from './analyze.js';
import {
  parseGoTestJson,
  toHarnessReport,
  type GoParsedTestCase,
} from './go-test-parser.js';

const execFileAsync = promisify(execFile);

export const GO_API_DEFAULT_IMAGE = 'golang:1.23-alpine';

export const GO_API_DEFAULT_INSTALL_LIMITS: SandboxLimits = {
  memoryMb: 512,
  cpus: 1,
  pids: 128,
  timeoutMs: 60_000,
  tmpfsMb: 256,
};

export const GO_API_DEFAULT_TEST_LIMITS: SandboxLimits = {
  memoryMb: 512,
  cpus: 1,
  pids: 128,
  timeoutMs: 90_000,
  tmpfsMb: 256,
};

export interface InjectedTestFile {
  relativePath: string;
  content: string;
}

export interface CreateGoApiRunnerOptions {
  sandbox: SandboxRunner;
  baseImage?: string;
  testFilesDir?: string;
  testFiles?: readonly InjectedTestFile[];
  limits?: SandboxLimits;
  installLimits?: SandboxLimits;
  analyzeLimits?: SandboxLimits;
  imageExists?: (image: string) => Promise<boolean>;
  dockerBinary?: string;
}

export interface GoInstallResult {
  ok: boolean;
  timedOut: boolean;
  oomKilled: boolean;
  exitCode: number | null;
  stdout: string;
  stderr: string;
}

export interface GoTestRunResult {
  ok: boolean;
  compileFailed: boolean;
  timedOut: boolean;
  oomKilled: boolean;
  testsPassed: number;
  testsTotal: number;
  testsFailed: number;
  testsSkipped: number;
  failingTests: string[];
  rawLogs: string;
  tests: GoParsedTestCase[];
}

export interface GoApiRunner extends ChallengeRunner {
  readonly id: 'go-api';
  readonly baseImage: string;
  readonly limits: SandboxLimits;
  install(ctx: RunContext): Promise<GoInstallResult>;
  runTests(ctx: RunContext): Promise<GoTestRunResult>;
  analyze(ctx: RunContext): Promise<QualityResult>;
}

function hasGoMod(workspaceDir: string): boolean {
  try {
    return lstatSync(join(workspaceDir, 'go.mod')).isFile();
  } catch {
    return false;
  }
}

function collectTestFilesFromDir(rootDir: string): InjectedTestFile[] {
  const files: InjectedTestFile[] = [];
  const realRoot = realpathSync(rootDir);

  function walk(currentDir: string, relPrefix: string): void {
    const entries = readdirSync(currentDir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      if (entry.isSymbolicLink()) {
        continue;
      }
      const fullPath = join(currentDir, entry.name);
      const relPath = relPrefix.length > 0 ? `${relPrefix}/${entry.name}` : entry.name;

      if (entry.isDirectory()) {
        walk(fullPath, relPath);
        continue;
      }
      if (entry.isFile() && entry.name.endsWith('_test.go')) {
        files.push({
          relativePath: relPath,
          content: readFileSync(fullPath, 'utf8'),
        });
      }
    }
  }

  walk(realRoot, '');
  return files;
}

function injectOfficialTestFiles(
  workspaceDir: string,
  testFiles: readonly InjectedTestFile[],
): void {
  if (testFiles.length === 0) {
    return;
  }

  const realWorkspace = realpathSync(workspaceDir);
  const workspacePrefix = realWorkspace === sep ? sep : `${realWorkspace}${sep}`;

  for (const file of testFiles) {
    const normalizedRel = file.relativePath.replace(/\\/g, '/').replace(/^\.\//, '');
    if (
      normalizedRel.length === 0 ||
      isAbsolute(normalizedRel) ||
      normalizedRel.split('/').includes('..') ||
      normalizedRel.includes('\0')
    ) {
      throw new Error(`Invalid injected test file path: ${file.relativePath}`);
    }

    const destPath = resolve(realWorkspace, normalizedRel);
    if (!destPath.startsWith(workspacePrefix)) {
      throw new Error(`Injected test file escapes workspace: ${file.relativePath}`);
    }

    mkdirSync(dirname(destPath), { recursive: true });
    try {
      const existing = lstatSync(destPath);
      if (existing.isSymbolicLink()) {
        throw new Error(`Refusing to overwrite symlinked test file: ${normalizedRel}`);
      }
    } catch (err: unknown) {
      if (
        err instanceof Error &&
        err.message.startsWith('Refusing to overwrite symlinked test file')
      ) {
        throw err;
      }
      // File does not exist yet; safe to write.
    }

    writeFileSync(destPath, file.content, 'utf8');
  }
}

/**
 * Create the ChallengeRunner for the Go API challenge (`go-api`).
 */
export function createGoApiRunner(options: CreateGoApiRunnerOptions): GoApiRunner {
  const baseImage = options.baseImage ?? GO_API_DEFAULT_IMAGE;
  const testLimits: SandboxLimits = {
    ...GO_API_DEFAULT_TEST_LIMITS,
    ...options.limits,
  };
  const installLimits: SandboxLimits = {
    ...GO_API_DEFAULT_INSTALL_LIMITS,
    ...options.installLimits,
  };
  const dockerBinary = options.dockerBinary ?? 'docker';

  const checkImageExists =
    options.imageExists ??
    (async (image: string): Promise<boolean> => {
      try {
        await execFileAsync(dockerBinary, ['image', 'inspect', image], {
          env: buildDockerEnv(),
          encoding: 'utf8',
        });
        return true;
      } catch {
        return false;
      }
    });

  async function install(ctx: RunContext): Promise<GoInstallResult> {
    if (!hasGoMod(ctx.workspaceDir)) {
      return {
        ok: false,
        timedOut: false,
        oomKilled: false,
        exitCode: null,
        stdout: '',
        stderr: 'go.mod not found in workspace',
      };
    }

    const result = await options.sandbox.run({
      image: baseImage,
      command: ['go', 'mod', 'download'],
      workspaceDir: ctx.workspaceDir,
      env: {
        GOPROXY: 'https://proxy.golang.org,direct',
        CGO_ENABLED: '0',
        GOMODCACHE: '/tmp/gomodcache',
        GOCACHE: '/tmp/gocache',
        HOME: '/tmp',
      },
      limits: installLimits,
      signal: ctx.signal,
    });

    const ok = result.exitCode === 0 && !result.timedOut && !result.oomKilled;
    return {
      ok,
      timedOut: result.timedOut,
      oomKilled: result.oomKilled,
      exitCode: result.exitCode,
      stdout: result.stdout,
      stderr: result.stderr,
    };
  }

  async function runTests(ctx: RunContext): Promise<GoTestRunResult> {
    const filesToInject: InjectedTestFile[] = [];
    if (options.testFilesDir) {
      filesToInject.push(...collectTestFilesFromDir(options.testFilesDir));
    }
    if (options.testFiles) {
      filesToInject.push(...options.testFiles);
    }
    injectOfficialTestFiles(ctx.workspaceDir, filesToInject);

    const result = await options.sandbox.run({
      image: baseImage,
      command: ['go', 'test', '-v', '-json', '-count=1', './...'],
      workspaceDir: ctx.workspaceDir,
      networkMode: { kind: 'none' },
      env: {
        CGO_ENABLED: '0',
        GOPROXY: 'off',
        GOMODCACHE: '/tmp/gomodcache',
        GOCACHE: '/tmp/gocache',
        HOME: '/tmp',
      },
      limits: testLimits,
      signal: ctx.signal,
    });

    const parsed = parseGoTestJson(result.stdout, result.stderr, result.exitCode);
    const ok =
      !result.timedOut &&
      !result.oomKilled &&
      !parsed.compileFailed &&
      result.exitCode === 0 &&
      parsed.testsFailed === 0;

    return {
      ok,
      compileFailed: parsed.compileFailed,
      timedOut: result.timedOut,
      oomKilled: result.oomKilled,
      testsPassed: parsed.testsPassed,
      testsTotal: parsed.testsTotal,
      testsFailed: parsed.testsFailed,
      testsSkipped: parsed.testsSkipped,
      failingTests: parsed.failingTests,
      rawLogs: parsed.rawLogs,
      tests: parsed.tests,
    };
  }

  async function analyze(ctx: RunContext): Promise<QualityResult> {
    return analyzeGoApiWorkspace(ctx, {
      sandbox: options.sandbox,
      baseImage,
      limits: options.analyzeLimits,
    });
  }

  async function run(input: RunnerInput): Promise<RunnerResult> {
    const imageOk = await checkImageExists(baseImage);
    if (!imageOk) {
      return {
        outcome: 'error',
        report: null,
        findings: [],
        errorCode: 'image_missing',
      };
    }

    if (!hasGoMod(input.workspaceDir)) {
      input.logger?.info(
        { runner: 'go-api', outcome: 'completed', missingGoMod: true },
        'Go API run skipped due to missing go.mod',
      );
      return {
        outcome: 'completed',
        report: null,
        findings: [{ code: 'missing_entry', level: 'error' }],
      };
    }

    let installResult: GoInstallResult;
    try {
      installResult = await install(input);
    } catch {
      return {
        outcome: 'error',
        report: null,
        findings: [{ code: 'harness_failed', level: 'error' }],
        errorCode: 'sandbox_error',
      };
    }

    if (installResult.timedOut) {
      input.logger?.warn({ runner: 'go-api', phase: 'install' }, 'Go module download timed out');
      return {
        outcome: 'timed_out',
        report: null,
        findings: [{ code: 'harness_timeout', level: 'error' }],
      };
    }

    if (!installResult.ok) {
      input.logger?.warn(
        { runner: 'go-api', phase: 'install', exitCode: installResult.exitCode },
        'Go module download failed',
      );
      return {
        outcome: 'completed',
        report: null,
        findings: [{ code: 'harness_failed', level: 'error' }],
      };
    }

    let testResult: GoTestRunResult;
    try {
      testResult = await runTests(input);
    } catch {
      return {
        outcome: 'error',
        report: null,
        findings: [{ code: 'harness_failed', level: 'error' }],
        errorCode: 'sandbox_error',
      };
    }

    if (testResult.timedOut) {
      input.logger?.warn({ runner: 'go-api', phase: 'runTests' }, 'Go test execution timed out');
      return {
        outcome: 'timed_out',
        report: null,
        findings: [{ code: 'harness_timeout', level: 'error' }],
      };
    }

    const report = toHarnessReport({
      testsPassed: testResult.testsPassed,
      testsTotal: testResult.testsTotal,
      testsFailed: testResult.testsFailed,
      testsSkipped: testResult.testsSkipped,
      failingTests: testResult.failingTests,
      compileFailed: testResult.compileFailed,
      rawLogs: testResult.rawLogs,
      tests: testResult.tests,
    });

    input.logger?.info(
      {
        runner: 'go-api',
        outcome: 'completed',
        compileFailed: testResult.compileFailed,
        testsTotal: testResult.testsTotal,
        testsPassed: testResult.testsPassed,
      },
      'Go API run completed',
    );

    return {
      outcome: 'completed',
      report,
      findings: [],
    };
  }

  return {
    id: 'go-api',
    baseImage,
    limits: testLimits,
    install,
    runTests,
    analyze,
    run,
  };
}
