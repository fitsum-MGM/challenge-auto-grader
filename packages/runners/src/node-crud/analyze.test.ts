import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SandboxRunner } from '@grader/sandbox';
import { afterEach, describe, expect, it } from 'vitest';
import { createNodeCrudRunner } from './index.js';
import { analyzeNodeCrudWorkspace } from './analyze.js';

const createdDirs: string[] = [];

async function makeTempWorkspace(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'node-crud-analyze-'));
  createdDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (createdDirs.length > 0) {
    const dir = createdDirs.pop();
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe('analyzeNodeCrudWorkspace', () => {
  it('scores a clean repository with README, .env.example, and clean JS/TS source', async () => {
    const dir = await makeTempWorkspace();
    await mkdir(join(dir, '.git'), { recursive: true });
    await writeFile(join(dir, '.git', '.env'), 'SECRET=ignored_inside_git\n');
    await writeFile(join(dir, '.env.example'), 'PORT=3000\n');
    await writeFile(join(dir, '.env.sample'), 'API_URL=http://localhost:3000\n');
    await writeFile(
      join(dir, 'README.md'),
      '# Challenge\n\nRun `npm install` and `npm start` to launch the server.\n',
    );
    await writeFile(
      join(dir, 'index.js'),
      'export function add(a, b) {\n  return a + b;\n}\n',
    );
    await writeFile(
      join(dir, 'helper.ts'),
      'export function greet(name: string): string {\n  return `Hello, ${name}`;\n}\n',
    );

    const result = await analyzeNodeCrudWorkspace({ workspaceDir: dir });

    expect(result.lint).toEqual({
      errorCount: 0,
      warningCount: 0,
      findings: [],
    });
    expect(result.complexity).toEqual({
      maxComplexity: 0,
      averageComplexity: 0,
      highComplexityFiles: [],
    });
    expect(result.hygiene).toEqual({
      hasNodeModules: false,
      hasEnvFile: false,
      potentialSecretsCount: 0,
      findings: [],
    });
    expect(result.documentation).toEqual({
      hasReadme: true,
      hasSetupInstructions: true,
      findings: [],
    });
  });

  it('detects committed node_modules, .env files, and secrets without leaking secret values', async () => {
    const dir = await makeTempWorkspace();
    await mkdir(join(dir, 'node_modules', 'pkg'), { recursive: true });
    await writeFile(join(dir, 'node_modules', 'pkg', 'index.js'), 'eval("1");\n');
    await writeFile(join(dir, '.env'), 'PORT=3000\n');
    await writeFile(join(dir, '.env.production'), 'DB_HOST=localhost\n');

    const awsSecret = 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY';
    const bearerSecret = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9_secret';
    await writeFile(
      join(dir, 'config.js'),
      [
        `const awsKey = "AWS_SECRET_ACCESS_KEY=${awsSecret}";`,
        'const pem = "-----BEGIN RSA PRIVATE KEY-----";',
        `const auth = "Bearer ${bearerSecret}";`,
        'export { awsKey, pem, auth };',
      ].join('\n'),
    );

    const result = await analyzeNodeCrudWorkspace({ workspaceDir: dir });

    expect(result.hygiene.hasNodeModules).toBe(true);
    expect(result.hygiene.hasEnvFile).toBe(true);
    expect(result.hygiene.potentialSecretsCount).toBe(3);
    expect(result.hygiene.findings.length).toBeGreaterThanOrEqual(5);

    const joinedFindings = result.hygiene.findings.join('\n');
    expect(joinedFindings).not.toContain(awsSecret);
    expect(joinedFindings).not.toContain(bearerSecret);
    // node_modules/pkg/index.js should not be linted
    expect(result.lint.errorCount).toBe(0);
  });

  it('detects high cyclomatic complexity in JS and TS files', async () => {
    const dir = await makeTempWorkspace();
    await writeFile(join(dir, 'README.md'), 'Run `npm test`.\n');
    await writeFile(
      join(dir, 'complex.js'),
      [
        'export function branchy(x) {',
        '  if (x === 1) return 1;',
        '  if (x === 2) return 2;',
        '  if (x === 3) return 3;',
        '  if (x === 4) return 4;',
        '  if (x === 5) return 5;',
        '  if (x === 6) return 6;',
        '  if (x === 7) return 7;',
        '  if (x === 8) return 8;',
        '  if (x === 9) return 9;',
        '  if (x === 10) return 10;',
        '  if (x === 11) return 11;',
        '  return 0;',
        '}',
      ].join('\n'),
    );

    const result = await analyzeNodeCrudWorkspace({ workspaceDir: dir });

    expect(result.complexity.maxComplexity).toBeGreaterThan(10);
    expect(result.complexity.averageComplexity).toBeGreaterThan(10);
    expect(result.complexity.highComplexityFiles).toEqual(['complex.js']);
    expect(result.lint.warningCount).toBeGreaterThanOrEqual(1);
  });

  it('reports lint errors and warnings', async () => {
    const dir = await makeTempWorkspace();
    await writeFile(join(dir, 'README.md'), 'Run `npm start`.\n');
    await writeFile(
      join(dir, 'bad.js'),
      [
        'const unusedVar = 42;',
        'eval("1 + 1");',
        'export const res = undeclaredGlobal + 1;',
      ].join('\n'),
    );

    const result = await analyzeNodeCrudWorkspace({ workspaceDir: dir });

    expect(result.lint.errorCount).toBeGreaterThanOrEqual(2);
    expect(result.lint.warningCount).toBeGreaterThanOrEqual(1);
    expect(result.lint.findings.length).toBeGreaterThanOrEqual(3);
  });

  it('detects missing README and README without setup instructions', async () => {
    const missingDir = await makeTempWorkspace();
    const missingRes = await analyzeNodeCrudWorkspace({ workspaceDir: missingDir });
    expect(missingRes.documentation).toEqual({
      hasReadme: false,
      hasSetupInstructions: false,
      findings: ['Missing README.md at repository root'],
    });

    const noSetupDir = await makeTempWorkspace();
    await writeFile(join(noSetupDir, 'readme.md'), '# Project\n\nJust a title.\n');
    const noSetupRes = await analyzeNodeCrudWorkspace({ workspaceDir: noSetupDir });
    expect(noSetupRes.documentation).toEqual({
      hasReadme: true,
      hasSetupInstructions: false,
      findings: ['README.md is missing setup or run instructions'],
    });
  });

  it('ignores candidate eslint.config.js and .eslintrc.json files', async () => {
    const dir = await makeTempWorkspace();
    await writeFile(join(dir, 'eslint.config.js'), 'throw new Error("UNTRUSTED_CONFIG_EXECUTED");\n');
    await writeFile(join(dir, '.eslintrc.json'), '{ "extends": "nonexistent-malicious-plugin" }\n');
    await writeFile(join(dir, 'index.js'), 'export const value = 1;\n');

    const result = await analyzeNodeCrudWorkspace({ workspaceDir: dir });

    expect(result.lint.errorCount).toBe(0);
    expect(result.lint.warningCount).toBe(0);
  });

  it('does not follow symlinks pointing outside the workspace', async () => {
    const dir = await makeTempWorkspace();
    const outsideDir = await makeTempWorkspace();
    await writeFile(join(outsideDir, '.env'), 'SECRET=outside\n');
    await symlink(join(outsideDir, '.env'), join(dir, '.env'));

    const result = await analyzeNodeCrudWorkspace({ workspaceDir: dir });

    expect(result.hygiene.hasEnvFile).toBe(false);
    expect(result.hygiene.potentialSecretsCount).toBe(0);
  });

  it('exposes analyze() on the node-crud ChallengeRunner', async () => {
    const dir = await makeTempWorkspace();
    await writeFile(join(dir, 'README.md'), 'Run `npm install` and `npm test`.\n');
    await writeFile(join(dir, 'index.js'), 'export const ok = true;\n');

    const stubSandbox = {} as SandboxRunner;
    const runner = createNodeCrudRunner({
      sandbox: stubSandbox,
      harnessDir: dir,
      depsImage: 'deps:1',
      harnessImage: 'harness:1',
      expectedPort: 3000,
      templateDependencies: [],
    });

    expect(typeof runner.analyze).toBe('function');
    const result = await runner.analyze!({ workspaceDir: dir });
    expect(result.documentation.hasReadme).toBe(true);
    expect(result.lint.errorCount).toBe(0);
  });
});
