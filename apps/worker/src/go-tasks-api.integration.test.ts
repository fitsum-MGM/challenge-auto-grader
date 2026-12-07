import {
  chmodSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createGoApiRunner, createRunnerRegistry } from '@grader/runners';
import {
  createSandboxRunner,
  type SandboxResult,
  type SandboxRunInput,
  type SandboxRunner,
} from '@grader/sandbox';
import { resolveScoringConfig, scoreResultSchema, scoreRun } from '@grader/scoring';
import {
  compareFingerprints,
  computeFileHash,
  generateFingerprints,
  isSupportedSourcePath,
  type SourceFile,
} from '@grader/similarity';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const FIXTURES_ROOT = fileURLToPath(
  new URL('../../../fixtures/challenges/go-tasks-api', import.meta.url),
);
const OFFICIAL_TESTS_DIR = join(FIXTURES_ROOT, 'official-tests');
const STARTER_DIR = join(FIXTURES_ROOT, 'starter');
const SAMPLES_DIR = join(FIXTURES_ROOT, 'samples');

function collectGoSourceFiles(dir: string): SourceFile[] {
  const files: SourceFile[] = [];
  function walk(current: string): void {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue;
      const fullPath = join(current, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === 'vendor' || entry.name === '.git') continue;
        walk(fullPath);
        continue;
      }
      if (!entry.isFile()) continue;
      const relPath = relative(dir, fullPath).split(sep).join('/');
      if (!isSupportedSourcePath(relPath)) continue;
      files.push({
        path: relPath,
        content: readFileSync(fullPath, 'utf8'),
      });
    }
  }
  walk(dir);
  return files;
}

function makeSandboxResult(overrides: Partial<SandboxResult> = {}): SandboxResult {
  return {
    exitCode: 0,
    signal: null,
    timedOut: false,
    oomKilled: false,
    outputTruncated: false,
    stdout: '',
    stderr: '',
    durationMs: 25,
    ...overrides,
  };
}

function createSampleMockSandbox(
  sampleName: 'perfect' | 'partial' | 'compile-error',
): SandboxRunner {
  const run = vi.fn((input: SandboxRunInput): Promise<SandboxResult> => {
    const cmd = input.command.join(' ');

    if (cmd.startsWith('go mod download')) {
      return Promise.resolve(makeSandboxResult({ exitCode: 0 }));
    }

    if (cmd.startsWith('gofmt -l')) {
      return Promise.resolve(
        makeSandboxResult({
          exitCode: 0,
          stdout: sampleName === 'partial' ? 'main.go\n' : '',
        }),
      );
    }

    if (cmd.startsWith('go vet')) {
      return Promise.resolve(
        makeSandboxResult({
          exitCode: sampleName === 'compile-error' ? 2 : 0,
          stderr:
            sampleName === 'compile-error'
              ? '# example.com/tasksapi\n./main.go:6:9: undefined: missingHandler\n'
              : '',
        }),
      );
    }

    if (cmd.startsWith('go test')) {
      if (sampleName === 'perfect') {
        return Promise.resolve(
          makeSandboxResult({
            exitCode: 0,
            stdout: [
              '{"Action":"run","Package":"example.com/tasksapi","Test":"TestHealth"}',
              '{"Action":"pass","Package":"example.com/tasksapi","Test":"TestHealth","Elapsed":0.01}',
              '{"Action":"run","Package":"example.com/tasksapi","Test":"TestCreateAndListTasks"}',
              '{"Action":"pass","Package":"example.com/tasksapi","Test":"TestCreateAndListTasks","Elapsed":0.02}',
              '{"Action":"run","Package":"example.com/tasksapi","Test":"TestCreateTaskValidation"}',
              '{"Action":"pass","Package":"example.com/tasksapi","Test":"TestCreateTaskValidation","Elapsed":0.01}',
              '{"Action":"run","Package":"example.com/tasksapi","Test":"TestGetTaskNotFound"}',
              '{"Action":"pass","Package":"example.com/tasksapi","Test":"TestGetTaskNotFound","Elapsed":0.01}',
              '{"Action":"pass","Package":"example.com/tasksapi","Elapsed":0.08}',
            ].join('\n'),
          }),
        );
      }

      if (sampleName === 'partial') {
        return Promise.resolve(
          makeSandboxResult({
            exitCode: 1,
            stdout: [
              '{"Action":"run","Package":"example.com/tasksapi","Test":"TestHealth"}',
              '{"Action":"pass","Package":"example.com/tasksapi","Test":"TestHealth","Elapsed":0.01}',
              '{"Action":"run","Package":"example.com/tasksapi","Test":"TestCreateAndListTasks"}',
              '{"Action":"pass","Package":"example.com/tasksapi","Test":"TestCreateAndListTasks","Elapsed":0.02}',
              '{"Action":"run","Package":"example.com/tasksapi","Test":"TestCreateTaskValidation"}',
              '{"Action":"fail","Package":"example.com/tasksapi","Test":"TestCreateTaskValidation","Elapsed":0.01}',
              '{"Action":"run","Package":"example.com/tasksapi","Test":"TestGetTaskNotFound"}',
              '{"Action":"fail","Package":"example.com/tasksapi","Test":"TestGetTaskNotFound","Elapsed":0.01}',
              '{"Action":"fail","Package":"example.com/tasksapi","Elapsed":0.08}',
            ].join('\n'),
          }),
        );
      }

      return Promise.resolve(
        makeSandboxResult({
          exitCode: 2,
          stdout: [
            '{"ImportPath":"example.com/tasksapi","Action":"build-output","Output":"# example.com/tasksapi\\n"}',
            '{"ImportPath":"example.com/tasksapi","Action":"build-output","Output":"./main.go:6:9: undefined: missingHandler\\n"}',
            '{"ImportPath":"example.com/tasksapi","Action":"build-fail"}',
            '{"Action":"fail","Package":"example.com/tasksapi","Elapsed":0}',
          ].join('\n'),
          stderr: 'FAIL\texample.com/tasksapi [build failed]\n',
        }),
      );
    }

    return Promise.resolve(makeSandboxResult({ exitCode: 1 }));
  });

  return {
    run,
    startContainer: vi.fn(),
    runWithServer: vi.fn(),
    verifySupport: vi.fn(() => Promise.resolve()),
    removeStaleSandboxes: vi.fn(() => Promise.resolve(0)),
  };
}

describe('go-tasks-api fixture pipeline integration', () => {
  let tempRoot: string;
  const scoringConfig = resolveScoringConfig(undefined);

  beforeAll(() => {
    tempRoot = mkdtempSync(join(tmpdir(), 'go-tasks-api-int-'));
  });

  afterAll(() => {
    rmSync(tempRoot, { recursive: true, force: true });
  });

  function copySampleWorkspace(sampleName: string): string {
    const dest = join(tempRoot, `${sampleName}-${Math.random().toString(36).slice(2, 8)}`);
    mkdirSync(dest, { recursive: true });
    cpSync(join(SAMPLES_DIR, sampleName), dest, { recursive: true });
    return dest;
  }

  it('scores perfect sample at 100 via RunnerRegistry, GoApiRunner, and scoreRun', async () => {
    const ws = copySampleWorkspace('perfect');
    const registry = createRunnerRegistry();
    registry.register(
      createGoApiRunner({
        sandbox: createSampleMockSandbox('perfect'),
        testFilesDir: OFFICIAL_TESTS_DIR,
        imageExists: () => Promise.resolve(true),
      }),
    );

    const runner = registry.get('go-api');
    const runResult = await runner.run({ workspaceDir: ws });
    expect(runResult.outcome).toBe('completed');
    expect(runResult.report?.tests).toHaveLength(4);
    expect(runResult.report?.serverReady).toBe(true);

    const quality = await runner.analyze({ workspaceDir: ws });
    const score = scoreResultSchema.parse(
      scoreRun(
        {
          report: runResult.report,
          findings: runResult.findings,
          quality,
        },
        scoringConfig,
      ),
    );

    expect(score.tests).toEqual({ passed: 4, total: 4 });
    expect(score.total).toBe(100);
  });

  it('scores partial sample in expected mid-range with formatting and doc deductions', async () => {
    const ws = copySampleWorkspace('partial');
    const runner = createGoApiRunner({
      sandbox: createSampleMockSandbox('partial'),
      testFilesDir: OFFICIAL_TESTS_DIR,
      imageExists: () => Promise.resolve(true),
    });

    const runResult = await runner.run({ workspaceDir: ws });
    expect(runResult.outcome).toBe('completed');
    expect(runResult.report?.tests).toHaveLength(4);

    const quality = await runner.analyze({ workspaceDir: ws });
    expect(quality.lint.warningCount).toBe(1);
    expect(quality.documentation.hasReadme).toBe(false);

    const score = scoreResultSchema.parse(
      scoreRun(
        {
          report: runResult.report,
          findings: runResult.findings,
          quality,
        },
        scoringConfig,
      ),
    );

    expect(score.tests).toEqual({ passed: 2, total: 4 });
    expect(score.total).toBeGreaterThanOrEqual(40);
    expect(score.total).toBeLessThanOrEqual(75);
  });

  it('handles compile-error sample gracefully with 0 passed tests and low score', async () => {
    const ws = copySampleWorkspace('compile-error');
    const runner = createGoApiRunner({
      sandbox: createSampleMockSandbox('compile-error'),
      testFilesDir: OFFICIAL_TESTS_DIR,
      imageExists: () => Promise.resolve(true),
    });

    const runResult = await runner.run({ workspaceDir: ws });
    expect(runResult.outcome).toBe('completed');
    expect(runResult.report?.serverReady).toBe(false);
    expect(runResult.report?.tests).toEqual([
      expect.objectContaining({ id: 'go-build', status: 'error', code: 'compile_error' }),
    ]);

    const quality = await runner.analyze({ workspaceDir: ws });
    const score = scoreResultSchema.parse(
      scoreRun(
        {
          report: runResult.report,
          findings: runResult.findings,
          quality,
        },
        scoringConfig,
      ),
    );

    expect(score.tests).toEqual({ passed: 0, total: 1 });
    expect(score.total).toBeLessThan(40);
  });

  it('flags near-duplicate Go submission against perfect sample while excluding starter boilerplate', () => {
    const starterFiles = collectGoSourceFiles(STARTER_DIR);
    const templateHashes = new Set(starterFiles.map((f) => computeFileHash(f.content)));

    const perfectProfile = generateFingerprints(
      collectGoSourceFiles(join(SAMPLES_DIR, 'perfect')),
      { templateHashes },
    );
    const duplicateProfile = generateFingerprints(
      collectGoSourceFiles(join(SAMPLES_DIR, 'near-duplicate')),
      { templateHashes },
    );
    const partialProfile = generateFingerprints(
      collectGoSourceFiles(join(SAMPLES_DIR, 'partial')),
      { templateHashes },
    );

    const duplicateComparison = compareFingerprints(perfectProfile, duplicateProfile);
    expect(duplicateComparison.similarity).toBeGreaterThanOrEqual(0.85);

    const partialComparison = compareFingerprints(perfectProfile, partialProfile);
    expect(partialComparison.similarity).toBeLessThan(0.85);
  });
});

describe.runIf(process.env.RUN_DOCKER_TESTS === '1')(
  'go-tasks-api Docker sandbox integration',
  () => {
    let rootDir: string;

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
      rootDir = mkdtempSync(join(tmpdir(), 'go-tasks-api-docker-'));
      chmodSync(rootDir, 0o755);
    });

    afterAll(() => {
      rmSync(rootDir, { recursive: true, force: true });
    });

    it('runs official tests against perfect sample inside golang:1.23-alpine', async () => {
      const ws = mkdtempSync(join(rootDir, 'perfect-'));
      cpSync(join(SAMPLES_DIR, 'perfect'), ws, { recursive: true });
      makeWorldReadable(ws);

      const sandbox = createSandboxRunner({ root: rootDir });
      const runner = createGoApiRunner({
        sandbox,
        testFilesDir: OFFICIAL_TESTS_DIR,
      });

      const res = await runner.run({ workspaceDir: ws });
      expect(res.outcome).toBe('completed');
      expect(res.report?.tests).toHaveLength(4);
      expect(res.report?.tests.every((t) => t.status === 'passed')).toBe(true);
    });
  },
);
