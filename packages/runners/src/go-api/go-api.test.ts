import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SandboxResult, SandboxRunInput, SandboxRunner } from '@grader/sandbox';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  GO_API_DEFAULT_IMAGE,
  analyzeGoApiWorkspace,
  createGoApiRunner,
  measureGoCyclomaticComplexity,
  parseGoTestJson,
  parseGoVetOutput,
  parseGofmtOutput,
  toHarnessReport,
} from '../index.js';

const createdDirs: string[] = [];

async function makeTempWorkspace(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'go-api-runner-'));
  createdDirs.push(dir);
  return dir;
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

function makeMockSandbox(
  handler: (input: SandboxRunInput) => Promise<SandboxResult> | SandboxResult,
): { sandbox: SandboxRunner; calls: SandboxRunInput[] } {
  const calls: SandboxRunInput[] = [];
  const run = vi.fn(async (input: SandboxRunInput) => {
    calls.push(input);
    return handler(input);
  });

  const sandbox: SandboxRunner = {
    run,
    startContainer: vi.fn(),
    runWithServer: vi.fn(),
    verifySupport: vi.fn(() => Promise.resolve()),
    removeStaleSandboxes: vi.fn(() => Promise.resolve(0)),
  };

  return { sandbox, calls };
}

afterEach(async () => {
  while (createdDirs.length > 0) {
    const dir = createdDirs.pop();
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe('parseGoTestJson & toHarnessReport', () => {
  it('parses all-passing go test -json output', () => {
    const stdout = [
      '{"Time":"2026-12-07T09:00:00Z","Action":"run","Package":"example.com/api","Test":"TestHealth"}',
      '{"Time":"2026-12-07T09:00:00Z","Action":"output","Package":"example.com/api","Test":"TestHealth","Output":"=== RUN   TestHealth\\n"}',
      '{"Time":"2026-12-07T09:00:00Z","Action":"pass","Package":"example.com/api","Test":"TestHealth","Elapsed":0.015}',
      '{"Time":"2026-12-07T09:00:00Z","Action":"run","Package":"example.com/api","Test":"TestCreateItem"}',
      '{"Time":"2026-12-07T09:00:00Z","Action":"pass","Package":"example.com/api","Test":"TestCreateItem","Elapsed":0.042}',
      '{"Time":"2026-12-07T09:00:00Z","Action":"pass","Package":"example.com/api","Elapsed":0.12}',
    ].join('\n');

    const parsed = parseGoTestJson(stdout, '', 0);
    expect(parsed.compileFailed).toBe(false);
    expect(parsed.testsTotal).toBe(2);
    expect(parsed.testsPassed).toBe(2);
    expect(parsed.testsFailed).toBe(0);
    expect(parsed.testsSkipped).toBe(0);
    expect(parsed.failingTests).toEqual([]);

    const report = toHarnessReport(parsed);
    expect(report.harness.id).toBe('go-api');
    expect(report.serverReady).toBe(true);
    expect(report.tests).toHaveLength(2);
    expect(report.tests[0]).toMatchObject({ id: 'testhealth', status: 'passed', durationMs: 15 });
    expect(report.tests[1]).toMatchObject({
      id: 'testcreateitem',
      status: 'passed',
      durationMs: 42,
    });
  });

  it('parses partial failures and skipped tests', () => {
    const stdout = [
      '{"Action":"run","Package":"example.com/api","Test":"TestGet"}',
      '{"Action":"pass","Package":"example.com/api","Test":"TestGet","Elapsed":0.01}',
      '{"Action":"run","Package":"example.com/api","Test":"TestCreate/invalid_payload"}',
      '{"Action":"output","Package":"example.com/api","Test":"TestCreate/invalid_payload","Output":"expected 400 got 500\\n"}',
      '{"Action":"fail","Package":"example.com/api","Test":"TestCreate/invalid_payload","Elapsed":0.02}',
      '{"Action":"run","Package":"example.com/api","Test":"TestOptional"}',
      '{"Action":"skip","Package":"example.com/api","Test":"TestOptional","Elapsed":0.0}',
      '{"Action":"fail","Package":"example.com/api","Elapsed":0.10}',
    ].join('\n');

    const parsed = parseGoTestJson(stdout, '', 1);
    expect(parsed.compileFailed).toBe(false);
    expect(parsed.testsTotal).toBe(3);
    expect(parsed.testsPassed).toBe(1);
    expect(parsed.testsFailed).toBe(1);
    expect(parsed.testsSkipped).toBe(1);
    expect(parsed.failingTests).toEqual(['TestCreate/invalid_payload']);
    expect(parsed.rawLogs).toContain('expected 400 got 500');

    const report = toHarnessReport(parsed);
    expect(report.tests.map((t) => t.status)).toEqual(['passed', 'failed', 'skipped']);
    expect(report.tests[1].code).toBe('test_failed');
  });

  it('handles compilation errors cleanly without crashing', () => {
    const stdout = [
      '{"ImportPath":"example.com/api","Action":"build-output","Output":"# example.com/api\\n"}',
      '{"ImportPath":"example.com/api","Action":"build-output","Output":"./main.go:14:2: undefined: missingSymbol\\n"}',
      '{"ImportPath":"example.com/api","Action":"build-fail"}',
      '{"Action":"fail","Package":"example.com/api","Elapsed":0}',
    ].join('\n');

    const parsed = parseGoTestJson(stdout, 'FAIL example.com/api [build failed]', 2);
    expect(parsed.compileFailed).toBe(true);
    expect(parsed.testsTotal).toBe(0);
    expect(parsed.testsPassed).toBe(0);
    expect(parsed.rawLogs).toContain('undefined: missingSymbol');

    const report = toHarnessReport(parsed);
    expect(report.serverReady).toBe(false);
    expect(report.tests).toEqual([
      {
        id: 'go-build',
        requirement: 'BUILD',
        level: 'required',
        status: 'error',
        durationMs: 0,
        code: 'compile_error',
      },
    ]);
  });
});

describe('GoApiRunner', () => {
  it('verifies go.mod in install() and runs go mod download with GOPROXY and CGO_ENABLED=0', async () => {
    const dir = await makeTempWorkspace();
    const { sandbox, calls } = makeMockSandbox(() => makeSandboxResult({ exitCode: 0 }));
    const runner = createGoApiRunner({
      sandbox,
      imageExists: () => Promise.resolve(true),
    });

    expect(runner.id).toBe('go-api');
    expect(runner.baseImage).toBe(GO_API_DEFAULT_IMAGE);

    const missingMod = await runner.install({ workspaceDir: dir });
    expect(missingMod.ok).toBe(false);
    expect(calls).toHaveLength(0);

    await writeFile(join(dir, 'go.mod'), 'module example.com/api\n\ngo 1.23\n');
    const okMod = await runner.install({ workspaceDir: dir });
    expect(okMod.ok).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0].image).toBe('golang:1.23-alpine');
    expect(calls[0].command).toEqual(['go', 'mod', 'download']);
    expect(calls[0].env).toMatchObject({
      GOPROXY: 'https://proxy.golang.org,direct',
      CGO_ENABLED: '0',
    });
  });

  it('injects official test files and executes go test offline in runTests()', async () => {
    const dir = await makeTempWorkspace();
    await writeFile(join(dir, 'go.mod'), 'module example.com/api\n\ngo 1.23\n');

    const { sandbox, calls } = makeMockSandbox(() =>
      makeSandboxResult({
        exitCode: 0,
        stdout: [
          '{"Action":"run","Package":"example.com/api","Test":"TestOfficial"}',
          '{"Action":"pass","Package":"example.com/api","Test":"TestOfficial","Elapsed":0.02}',
        ].join('\n'),
      }),
    );

    const runner = createGoApiRunner({
      sandbox,
      imageExists: () => Promise.resolve(true),
      testFiles: [
        {
          relativePath: 'official_api_test.go',
          content: 'package main\nimport "testing"\nfunc TestOfficial(t *testing.T) {}\n',
        },
      ],
    });

    const result = await runner.runTests({ workspaceDir: dir });
    expect(result.ok).toBe(true);
    expect(result.testsPassed).toBe(1);
    expect(result.testsTotal).toBe(1);

    const injected = await readFile(join(dir, 'official_api_test.go'), 'utf8');
    expect(injected).toContain('func TestOfficial');

    expect(calls).toHaveLength(1);
    expect(calls[0].networkMode).toEqual({ kind: 'none' });
    expect(calls[0].command).toEqual(['go', 'test', '-v', '-json', '-count=1', './...']);
    expect(calls[0].env).toMatchObject({
      CGO_ENABLED: '0',
      GOPROXY: 'off',
    });
  });

  it('completes two-phase run() and returns a valid HarnessReport', async () => {
    const dir = await makeTempWorkspace();
    await writeFile(join(dir, 'go.mod'), 'module example.com/api\n\ngo 1.23\n');

    const { sandbox, calls } = makeMockSandbox((input) => {
      if (input.command[1] === 'mod') {
        return makeSandboxResult({ exitCode: 0 });
      }
      return makeSandboxResult({
        exitCode: 0,
        stdout: [
          '{"Action":"run","Package":"example.com/api","Test":"TestRoutes"}',
          '{"Action":"pass","Package":"example.com/api","Test":"TestRoutes","Elapsed":0.03}',
        ].join('\n'),
      });
    });

    const runner = createGoApiRunner({
      sandbox,
      imageExists: () => Promise.resolve(true),
    });

    const result = await runner.run({ workspaceDir: dir });
    expect(result.outcome).toBe('completed');
    expect(result.findings).toEqual([]);
    expect(result.report?.harness.id).toBe('go-api');
    expect(result.report?.tests).toHaveLength(1);
    expect(calls).toHaveLength(2);
  });

  it('returns missing_entry when go.mod is absent during run()', async () => {
    const dir = await makeTempWorkspace();
    const { sandbox } = makeMockSandbox(() => makeSandboxResult());
    const runner = createGoApiRunner({
      sandbox,
      imageExists: () => Promise.resolve(true),
    });

    const result = await runner.run({ workspaceDir: dir });
    expect(result).toEqual({
      outcome: 'completed',
      report: null,
      findings: [{ code: 'missing_entry', level: 'error' }],
    });
  });
});

describe('Go lint, complexity, hygiene, and documentation analysis', () => {
  it('parses gofmt -l and go vet outputs', () => {
    const fmt = parseGofmtOutput('./main.go\nhandlers/user.go\nvendor/lib/x.go\n');
    expect(fmt.warningCount).toBe(2);
    expect(fmt.findings).toEqual([
      'gofmt: main.go is not formatted',
      'gofmt: handlers/user.go is not formatted',
    ]);

    const vet = parseGoVetOutput(
      '',
      '# example.com/api\n./main.go:12:5: fmt.Printf format %d has arg s of wrong type string\n',
    );
    expect(vet.errorCount).toBe(1);
    expect(vet.findings).toEqual([
      'go vet: ./main.go:12:5: fmt.Printf format %d has arg s of wrong type string',
    ]);
  });

  it('computes Go function cyclomatic complexity and ignores comments/strings', () => {
    const goSource = `
      package main

      func simple() int {
        // if for case && || inside comment should not count
        msg := "if a && b || c { for case }"
        _ = msg
        return 1
      }

      func (s *Server) complexHandler(a int, b bool) int {
        if a > 0 && b {
          for i := 0; i < a; i++ {
            switch i {
            case 1:
              if i == 1 || a == 2 {
                return 1
              }
            case 2:
              return 2
            }
          }
        }
        return 0
      }
    `;

    const stats = measureGoCyclomaticComplexity(goSource);
    expect(stats.functionCount).toBe(2);
    // simple = 1, complexHandler = 1 + if + && + for + case + if + || + case = 8
    expect(stats.maxComplexity).toBe(8);
    expect(stats.totalComplexity).toBe(9);
  });

  it('produces a complete QualityResult with vendor/, .env, secret, and README checks', async () => {
    const dir = await makeTempWorkspace();
    await mkdir(join(dir, 'vendor', 'pkg'), { recursive: true });
    await writeFile(join(dir, 'vendor', 'pkg', 'lib.go'), 'package pkg\nfunc X() {}\n');
    await writeFile(join(dir, '.env'), 'PORT=8080\n');
    await writeFile(join(dir, '.env.example'), 'PORT=8080\n');
    await writeFile(
      join(dir, 'README.md'),
      '# Go API\n\nRun `go run .` and `go test ./...`.\n',
    );

    const secretToken = 'ghp_1234567890abcdef1234567890abcdef';
    await writeFile(
      join(dir, 'main.go'),
      [
        'package main',
        `const token = "${secretToken}"`,
        'func complexFn(x int) int {',
        '  if x > 0 && x < 10 || x == 42 {',
        '    for i := 0; i < x; i++ {',
        '      if i == 1 || i == 2 {',
        '        switch i {',
        '        case 1:',
        '          if x > 5 { return 1 }',
        '        case 2:',
        '          if x > 6 && x < 9 { return 2 }',
        '        case 3:',
        '          return 3',
        '        }',
        '      }',
        '    }',
        '  }',
        '  return 0',
        '}',
      ].join('\n'),
    );

    const { sandbox } = makeMockSandbox((input) => {
      if (input.command[0] === 'gofmt') {
        return makeSandboxResult({ stdout: 'main.go\n' });
      }
      return makeSandboxResult({
        exitCode: 2,
        stderr: './main.go:3:1: unreachable code\n',
      });
    });

    const result = await analyzeGoApiWorkspace(
      { workspaceDir: dir },
      { sandbox, baseImage: 'golang:1.23-alpine' },
    );

    expect(result.lint.warningCount).toBe(1);
    expect(result.lint.errorCount).toBe(1);
    expect(result.complexity.maxComplexity).toBeGreaterThan(10);
    expect(result.complexity.highComplexityFiles).toEqual(['main.go']);
    expect(result.hygiene.hasEnvFile).toBe(true);
    expect(result.hygiene.potentialSecretsCount).toBe(1);
    expect(result.hygiene.findings.join('\n')).toContain('Committed vendor directory detected');
    expect(result.hygiene.findings.join('\n')).not.toContain(secretToken);
    expect(result.documentation).toEqual({
      hasReadme: true,
      hasSetupInstructions: true,
      findings: [],
    });
  });
});
