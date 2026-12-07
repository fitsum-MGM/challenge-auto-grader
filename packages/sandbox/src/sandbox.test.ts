import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  OutputCollector,
  SANDBOX_LIMIT_DEFAULTS,
  SANDBOX_LIMIT_MAXIMA,
  SandboxInputError,
  SandboxPreflightError,
  buildDockerArgs,
  buildDockerEnv,
  createSandboxRunner,
  generateContainerName,
  validateAndClampLimits,
  type SandboxRunInput,
} from './index.js';

describe('sandbox unit tests', () => {
  let rootDir: string;
  let validWorkspace: string;
  let outsideDir: string;
  let fileInRoot: string;

  beforeAll(() => {
    rootDir = mkdtempSync(join(tmpdir(), 'sandbox-unit-root-'));
    validWorkspace = join(rootDir, 'ws');
    mkdirSync(validWorkspace);
    fileInRoot = join(rootDir, 'not-a-dir.txt');
    writeFileSync(fileInRoot, 'hello');
    outsideDir = mkdtempSync(join(tmpdir(), 'sandbox-unit-outside-'));
    symlinkSync(outsideDir, join(rootDir, 'escape-link'));
  });

  afterAll(() => {
    rmSync(rootDir, { recursive: true, force: true });
    rmSync(outsideDir, { recursive: true, force: true });
  });

  describe('buildDockerArgs', () => {
    const args = buildDockerArgs(
      {
        image: 'node:26-slim',
        command: ['node', '--privileged', '-e', 'console.log(1)'],
        workspaceDir: '/tmp/ws',
        env: { FOO: 'bar' },
      },
      'grader-sandbox-0123456789abcdef',
    );

    it.each([
      ['--name', 'grader-sandbox-0123456789abcdef'],
      ['--label', 'grader.sandbox=1'],
      ['--network', 'none'],
      ['--cap-drop', 'ALL'],
      ['--security-opt', 'no-new-privileges'],
      ['--pids-limit', '128'],
      ['--memory', '256m'],
      ['--memory-swap', '256m'],
      ['--cpus', '1'],
      ['--ulimit', 'nofile=256:256'],
      ['--ulimit', 'core=0'],
      ['--ulimit', 'fsize=67108864'],
      ['--tmpfs', '/tmp:rw,noexec,nosuid,nodev,size=64m'],
      ['--user', '65534:65534'],
      ['--ipc', 'none'],
      ['--pull', 'never'],
      ['--mount', 'type=bind,src=/tmp/ws,dst=/workspace,readonly'],
      ['--workdir', '/workspace'],
      ['--env', 'FOO=bar'],
    ])('includes required flag pair %s %s', (flag, value) => {
      const idx = args.indexOf(flag);
      expect(idx).toBeGreaterThanOrEqual(0);
      // --ulimit appears multiple times; verify the specific value follows one of its occurrences.
      const matchingValues = args
        .map((arg, i) => (arg === flag ? args[i + 1] : undefined))
        .filter((v) => v !== undefined);
      expect(matchingValues).toContain(value);
    });

    it('includes --read-only and --init and excludes forbidden flags before the image', () => {
      expect(args).toContain('--read-only');
      expect(args).toContain('--init');

      const imageIndex = args.indexOf('node:26-slim');
      expect(imageIndex).toBeGreaterThan(0);

      const dockerFlags = args.slice(0, imageIndex);
      for (const forbidden of [
        '--privileged',
        '-p',
        '--publish',
        '--pid',
        '--add-host',
        '--cap-add',
      ]) {
        expect(dockerFlags).not.toContain(forbidden);
      }
      expect(dockerFlags.some((a) => a.includes('docker.sock'))).toBe(false);
      expect(dockerFlags.filter((a) => a === '--mount')).toHaveLength(1);
      expect(dockerFlags.filter((a) => a === '--security-opt')).toHaveLength(1);

      const networkFlags = dockerFlags
        .map((arg, i) => (arg === '--network' ? dockerFlags[i + 1] : undefined))
        .filter((v): v is string => v !== undefined);
      expect(networkFlags).toHaveLength(1);
      expect(networkFlags[0]).toMatch(/^(none|container:grader-sandbox-[a-f0-9]{16})$/);

      // Command items (including "--privileged" as user arg) stay after the image.
      expect(args.slice(imageIndex)).toEqual([
        'node:26-slim',
        'node',
        '--privileged',
        '-e',
        'console.log(1)',
      ]);
    });

    it('emits zero --env flags when env is omitted and never leaks host process.env', () => {
      const prevJwt = process.env.JWT_SECRET;
      const prevWebhook = process.env.GITHUB_WEBHOOK_SECRET;
      process.env.JWT_SECRET = 'host-jwt-canary-secret-value';
      process.env.GITHUB_WEBHOOK_SECRET = 'host-webhook-canary-secret-value';

      try {
        const cleanArgs = buildDockerArgs(
          {
            image: 'node:26-slim',
            command: ['node', '-e', 'console.log(1)'],
            workspaceDir: '/tmp/ws',
            limits: { memoryMb: 128, cpus: 0.5, pids: 64, tmpfsMb: 32 },
          },
          'grader-sandbox-abcdef0123456789',
        );

        const imageIndex = cleanArgs.indexOf('node:26-slim');
        const dockerFlags = cleanArgs.slice(0, imageIndex);
        expect(dockerFlags).not.toContain('--env');
        expect(cleanArgs.join(' ')).not.toContain('host-jwt-canary-secret-value');
        expect(cleanArgs.join(' ')).not.toContain('host-webhook-canary-secret-value');

        // MemorySwap must equal Memory to disable swap, and tmpfs/pids/cpus must reflect limits.
        expect(dockerFlags[dockerFlags.indexOf('--memory') + 1]).toBe('128m');
        expect(dockerFlags[dockerFlags.indexOf('--memory-swap') + 1]).toBe('128m');
        expect(dockerFlags[dockerFlags.indexOf('--pids-limit') + 1]).toBe('64');
        expect(dockerFlags[dockerFlags.indexOf('--cpus') + 1]).toBe('0.5');
        expect(dockerFlags[dockerFlags.indexOf('--tmpfs') + 1]).toBe(
          '/tmp:rw,noexec,nosuid,nodev,size=32m',
        );
      } finally {
        if (prevJwt === undefined) {
          delete process.env.JWT_SECRET;
        } else {
          process.env.JWT_SECRET = prevJwt;
        }
        if (prevWebhook === undefined) {
          delete process.env.GITHUB_WEBHOOK_SECRET;
        } else {
          process.env.GITHUB_WEBHOOK_SECRET = prevWebhook;
        }
      }
    });
  });

  describe('input validation', () => {
    it.each<[string, Partial<SandboxRunInput>]>([
      ['image starting with -', { image: '-node:26-slim' }],
      ['image with space', { image: 'node 26:slim' }],
      ['image with semicolon', { image: 'node;rm' }],
      ['image with $(x)', { image: 'node$(id)' }],
      ['image with ..', { image: 'org/../node:26-slim' }],
      ['uppercase image repository', { image: 'Node:26-slim' }],
      ['empty command', { command: [] }],
      ['65 command items', { command: Array.from({ length: 65 }, () => 'x') }],
      ['NUL byte in command', { command: ['node\0-v'] }],
      ['4097-char command item', { command: ['a'.repeat(4097)] }],
      ['invalid env key', { env: { 'bad-key': '1' } }],
      [
        '21 env entries',
        {
          env: Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`K_${i}`, '1'])),
        },
      ],
      ['relative workspaceDir', { workspaceDir: 'relative/path' }],
      ['workspaceDir with ..', { workspaceDir: '' }],
      ['missing workspaceDir', { workspaceDir: '/nonexistent/sandbox/dir/xyz' }],
      ['file instead of directory', { workspaceDir: '' }],
      ['symlink escaping root', { workspaceDir: '' }],
    ])('rejects %s with SandboxInputError without spawning', async (label, override) => {
      const fakeBinDir = mkdtempSync(join(tmpdir(), 'sandbox-fake-bin-'));
      const markerFile = join(fakeBinDir, 'spawned');
      const fakeDocker = join(fakeBinDir, 'docker');
      writeFileSync(fakeDocker, `#!/bin/sh\ntouch "${markerFile}"\nexit 1\n`);
      chmodSync(fakeDocker, 0o755);

      let workspaceDir = validWorkspace;
      if (label === 'workspaceDir with ..') {
        workspaceDir = `${validWorkspace}/../ws`;
      } else if (label === 'file instead of directory') {
        workspaceDir = fileInRoot;
      } else if (label === 'symlink escaping root') {
        workspaceDir = join(rootDir, 'escape-link');
      } else if (override.workspaceDir !== undefined) {
        workspaceDir = override.workspaceDir;
      }

      const runner = createSandboxRunner({ root: rootDir, dockerBinary: fakeDocker });

      try {
        await expect(
          runner.run({
            image: override.image ?? 'node:26-slim',
            command: override.command ?? ['node', '-v'],
            workspaceDir,
            env: override.env,
          }),
        ).rejects.toThrow(SandboxInputError);
      } finally {
        const { existsSync } = await import('node:fs');
        expect(existsSync(markerFile)).toBe(false);
        rmSync(fakeBinDir, { recursive: true, force: true });
      }
    });
  });

  describe('limits', () => {
    it('applies defaults and clamps values above maxima while rejecting zero or negative', () => {
      const defaults = validateAndClampLimits();
      expect(defaults.effective).toEqual(SANDBOX_LIMIT_DEFAULTS);
      expect(defaults.clamped).toBe(false);

      const clamped = validateAndClampLimits({
        memoryMb: 9999,
        cpus: 16,
        pids: 9999,
        timeoutMs: 9999999,
        maxOutputBytes: 99999999,
        tmpfsMb: 9999,
      });
      expect(clamped.effective).toEqual(SANDBOX_LIMIT_MAXIMA);
      expect(clamped.clamped).toBe(true);

      for (const bad of [0, -1]) {
        expect(() => validateAndClampLimits({ memoryMb: bad })).toThrow(SandboxInputError);
        expect(() => validateAndClampLimits({ cpus: bad })).toThrow(SandboxInputError);
        expect(() => validateAndClampLimits({ pids: bad })).toThrow(SandboxInputError);
        expect(() => validateAndClampLimits({ timeoutMs: bad })).toThrow(SandboxInputError);
        expect(() => validateAndClampLimits({ maxOutputBytes: bad })).toThrow(SandboxInputError);
        expect(() => validateAndClampLimits({ tmpfsMb: bad })).toThrow(SandboxInputError);
      }
    });
  });

  describe('container names', () => {
    it('generates unique names matching /^grader-sandbox-[a-f0-9]{16}$/', () => {
      const a = generateContainerName();
      const b = generateContainerName();
      expect(a).toMatch(/^grader-sandbox-[a-f0-9]{16}$/);
      expect(b).toMatch(/^grader-sandbox-[a-f0-9]{16}$/);
      expect(a).not.toBe(b);
    });
  });

  describe('docker environment', () => {
    it('forwards only PATH, HOME, and DOCKER_HOST and drops canary host variables', () => {
      const env = buildDockerEnv({
        PATH: '/usr/bin',
        HOME: '/home/test',
        DOCKER_HOST: 'unix:///var/run/docker.sock',
        CANARY_SECRET_VAR: 'must-not-leak',
      });
      expect(env).toEqual({
        PATH: '/usr/bin',
        HOME: '/home/test',
        DOCKER_HOST: 'unix:///var/run/docker.sock',
      });
      expect('CANARY_SECRET_VAR' in env).toBe(false);
    });
  });

  describe('output collector', () => {
    it('truncates at maxOutputBytes without splitting multi-byte UTF-8 characters', () => {
      let truncatedCalls = 0;
      const collector = new OutputCollector(5, () => {
        truncatedCalls += 1;
      });

      // "a" (1 byte) + "€" (3 bytes) + "€" (3 bytes) -> total 7 bytes; max 5 bytes should keep "a€" (4 bytes).
      collector.appendStdout(Buffer.from('a€€', 'utf8'));

      expect(collector.outputTruncated).toBe(true);
      expect(truncatedCalls).toBe(1);
      expect(collector.stdout).toBe('a€');
      expect(collector.stdout.includes('\uFFFD')).toBe(false);
      expect(Buffer.byteLength(collector.stdout, 'utf8')).toBeLessThanOrEqual(5);
    });
  });

  describe('preflight verification', () => {
    it('throws SandboxPreflightError and never starts a container when ReadonlyRootfs is false', async () => {
      const fakeBinDir = mkdtempSync(join(tmpdir(), 'sandbox-preflight-fake-'));
      const runMarker = join(fakeBinDir, 'run-called');
      const fakeDocker = join(fakeBinDir, 'docker');

      const script = `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const sub = args[0];
if (sub === 'create') {
  process.exit(0);
}
if (sub === 'inspect') {
  process.stdout.write(JSON.stringify([{
    Config: { User: '65534:65534' },
    HostConfig: {
      NetworkMode: 'none',
      ReadonlyRootfs: false,
      CapDrop: ['ALL'],
      SecurityOpt: ['no-new-privileges'],
      Memory: 256 * 1024 * 1024,
      PidsLimit: 128,
      NanoCpus: 1000000000,
      Privileged: false,
      PortBindings: {}
    }
  }]));
  process.exit(0);
}
if (sub === 'rm') {
  process.exit(0);
}
if (sub === 'run') {
  fs.writeFileSync(${JSON.stringify(runMarker)}, 'ran');
  process.exit(0);
}
process.exit(1);
`;
      writeFileSync(fakeDocker, script);
      chmodSync(fakeDocker, 0o755);

      const runner = createSandboxRunner({ root: rootDir, dockerBinary: fakeDocker });

      try {
        await expect(
          runner.run({
            image: 'node:26-slim',
            command: ['node', '-v'],
            workspaceDir: validWorkspace,
          }),
        ).rejects.toThrow(SandboxPreflightError);

        const { existsSync } = await import('node:fs');
        expect(existsSync(runMarker)).toBe(false);
      } finally {
        rmSync(fakeBinDir, { recursive: true, force: true });
      }
    });
  });
});
