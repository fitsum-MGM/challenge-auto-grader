import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SandboxInputError, buildDockerArgs, createSandboxRunner } from './index.js';

describe('server and harness unit tests', () => {
  let rootDir: string;
  let validWorkspace: string;

  beforeAll(() => {
    rootDir = mkdtempSync(join(tmpdir(), 'sandbox-server-unit-'));
    validWorkspace = join(rootDir, 'ws');
    mkdirSync(validWorkspace);
  });

  afterAll(() => {
    rmSync(rootDir, { recursive: true, force: true });
  });

  describe('networkMode in buildDockerArgs', () => {
    it('emits --network none by default', () => {
      const args = buildDockerArgs(
        {
          image: 'node:26-slim',
          command: ['node', '-v'],
          workspaceDir: validWorkspace,
        },
        'grader-sandbox-0123456789abcdef',
      );
      const imageIndex = args.indexOf('node:26-slim');
      const dockerFlags = args.slice(0, imageIndex);
      const networkValues = dockerFlags
        .map((arg, i) => (arg === '--network' ? dockerFlags[i + 1] : undefined))
        .filter((v): v is string => v !== undefined);

      expect(networkValues).toEqual(['none']);
      expect(dockerFlags.some((a) => a.startsWith('--network='))).toBe(false);
    });

    it('emits --network container:<name> for a valid container networkMode and no other network flag', () => {
      const targetName = 'grader-sandbox-abcdef0123456789';
      const args = buildDockerArgs(
        {
          image: 'node:26-slim',
          command: ['node', '-v'],
          workspaceDir: validWorkspace,
          networkMode: { kind: 'container', name: targetName },
        },
        'grader-sandbox-0123456789abcdef',
      );
      const imageIndex = args.indexOf('node:26-slim');
      const dockerFlags = args.slice(0, imageIndex);
      const networkValues = dockerFlags
        .map((arg, i) => (arg === '--network' ? dockerFlags[i + 1] : undefined))
        .filter((v): v is string => v !== undefined);

      expect(networkValues).toEqual([`container:${targetName}`]);
      expect(dockerFlags.some((a) => a.startsWith('--network='))).toBe(false);
    });
  });

  describe('invalid container networkMode names rejected before spawn', () => {
    it.each<[string, string]>([
      ['host', 'host'],
      ['bridge', 'bridge'],
      ['container:postgres', 'container:postgres'],
      ['postgres', 'postgres'],
      ['empty string', ''],
      ['uppercase hex', 'grader-sandbox-0123456789ABCDEF'],
      ['15 hex characters', 'grader-sandbox-0123456789abcde'],
      ['17 hex characters', 'grader-sandbox-0123456789abcdef0'],
      ['path traversal with ..', 'grader-sandbox-0123456789abcdef/../other'],
      ['absolute path', '/tmp/grader-sandbox-0123456789abcdef'],
      ['valid-looking name not started by this runner', 'grader-sandbox-0123456789abcdef'],
    ])('rejects %s with SandboxInputError without spawning docker', async (_label, name) => {
      const fakeBinDir = mkdtempSync(join(tmpdir(), 'sandbox-net-spy-'));
      const markerFile = join(fakeBinDir, 'spawned');
      const fakeDocker = join(fakeBinDir, 'docker');
      writeFileSync(fakeDocker, `#!/bin/sh\ntouch "${markerFile}"\nexit 1\n`);
      chmodSync(fakeDocker, 0o755);

      const runner = createSandboxRunner({ root: rootDir, dockerBinary: fakeDocker });

      try {
        await expect(
          runner.run({
            image: 'node:26-slim',
            command: ['node', '-v'],
            workspaceDir: validWorkspace,
            networkMode: { kind: 'container', name },
          }),
        ).rejects.toThrow(SandboxInputError);
        expect(existsSync(markerFile)).toBe(false);
      } finally {
        rmSync(fakeBinDir, { recursive: true, force: true });
      }
    });
  });

  describe('server vs harness detach flag', () => {
    it('includes --detach and all hardening flags in server mode and excludes --detach in run mode', () => {
      const serverArgs = buildDockerArgs(
        {
          image: 'node:26-slim',
          command: ['node', '-e', 'setInterval(()=>{},1000)'],
          workspaceDir: validWorkspace,
        },
        'grader-sandbox-0123456789abcdef',
        { detach: true },
      );
      const runArgs = buildDockerArgs(
        {
          image: 'node:26-slim',
          command: ['node', '-v'],
          workspaceDir: validWorkspace,
        },
        'grader-sandbox-fedcba9876543210',
      );

      const serverFlags = serverArgs.slice(0, serverArgs.indexOf('node:26-slim'));
      const runFlags = runArgs.slice(0, runArgs.indexOf('node:26-slim'));

      expect(serverFlags).toContain('--detach');
      expect(runFlags).not.toContain('--detach');

      for (const requiredFlag of [
        '--read-only',
        '--cap-drop',
        '--security-opt',
        '--pids-limit',
        '--memory',
        '--memory-swap',
        '--cpus',
        '--ulimit',
        '--tmpfs',
        '--user',
        '--ipc',
        '--init',
        '--pull',
        '--mount',
        '--workdir',
        '--network',
        '--label',
      ]) {
        expect(serverFlags).toContain(requiredFlag);
        expect(runFlags).toContain(requiredFlag);
      }
    });
  });

  describe('runWithServer with fake docker binary', () => {
    function createFakeDockerScript(
      fakeDir: string,
      callsLog: string,
      options: {
        serverRunning?: boolean;
        serverExitCode?: number;
        serverLogs?: string;
        harnessExitCode?: number;
        harnessHang?: boolean;
      },
    ): string {
      const fakeDocker = join(fakeDir, 'docker');
      const script = `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(callsLog)}, JSON.stringify(args) + '\\n');
const sub = args[0];

if (sub === 'create') {
  process.exit(0);
}
if (sub === 'inspect') {
  const target = args[1];
  const isDetachedServer = fs.existsSync(${JSON.stringify(join(fakeDir, 'server-name'))}) &&
    fs.readFileSync(${JSON.stringify(join(fakeDir, 'server-name'))}, 'utf8').trim() === target;
  if (isDetachedServer) {
    process.stdout.write(JSON.stringify([{
      State: {
        Running: ${options.serverRunning ?? true},
        OOMKilled: false,
        ExitCode: ${options.serverExitCode ?? 0}
      }
    }]));
    process.exit(0);
  }
  process.stdout.write(JSON.stringify([{
    Config: { User: '65534:65534' },
    HostConfig: {
      NetworkMode: 'none',
      ReadonlyRootfs: true,
      CapDrop: ['ALL'],
      SecurityOpt: ['no-new-privileges'],
      Memory: 256 * 1024 * 1024,
      PidsLimit: 128,
      NanoCpus: 1000000000,
      Privileged: false,
      PortBindings: {}
    },
    State: {
      Running: false,
      OOMKilled: false,
      ExitCode: ${options.harnessExitCode ?? 0}
    }
  }]));
  process.exit(0);
}
if (sub === 'run') {
  const nameIdx = args.indexOf('--name');
  const name = nameIdx >= 0 ? args[nameIdx + 1] : '';
  if (args.includes('--detach')) {
    fs.writeFileSync(${JSON.stringify(join(fakeDir, 'server-name'))}, name);
    process.stdout.write(name + '\\n');
    process.exit(0);
  }
  if (${Boolean(options.harnessHang)}) {
    fs.writeFileSync(${JSON.stringify(join(fakeDir, 'harness-pid'))}, String(process.pid));
    setInterval(() => {}, 1000);
    return;
  }
  process.exit(${options.harnessExitCode ?? 0});
}
if (sub === 'logs') {
  process.stdout.write(${JSON.stringify(options.serverLogs ?? '')});
  process.exit(0);
}
if (sub === 'kill') {
  const pidFile = ${JSON.stringify(join(fakeDir, 'harness-pid'))};
  if (fs.existsSync(pidFile)) {
    const pid = Number(fs.readFileSync(pidFile, 'utf8').trim());
    try { process.kill(pid, 'SIGKILL'); } catch {}
  }
  process.exit(0);
}
if (sub === 'rm') {
  process.exit(0);
}
process.exit(1);
`;
      writeFileSync(fakeDocker, script);
      chmodSync(fakeDocker, 0o755);
      return fakeDocker;
    }

    it('returns harness null and exitedEarly true without running harness when server is not running after start, and removes server', async () => {
      const fakeDir = mkdtempSync(join(tmpdir(), 'sandbox-fake-early-'));
      const callsLog = join(fakeDir, 'calls.log');
      const fakeDocker = createFakeDockerScript(fakeDir, callsLog, {
        serverRunning: false,
        serverExitCode: 42,
        serverLogs: 'server crashed early\n',
      });
      const runner = createSandboxRunner({ root: rootDir, dockerBinary: fakeDocker });

      try {
        const result = await runner.runWithServer({
          server: {
            image: 'node:26-slim',
            command: ['node', '-e', 'process.exit(42)'],
            workspaceDir: validWorkspace,
          },
          harness: {
            image: 'node:26-slim',
            command: ['node', '-e', 'console.log("should-not-run")'],
            workspaceDir: validWorkspace,
          },
        });

        expect(result.harness).toBeNull();
        expect(result.server.exitedEarly).toBe(true);
        expect(result.server.exitCode).toBe(42);
        expect(result.server.logs).toBe('server crashed early\n');

        const serverName = readFileSync(join(fakeDir, 'server-name'), 'utf8').trim();
        const calls = readFileSync(callsLog, 'utf8')
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line) as string[]);

        const nonDetachRuns = calls.filter((c) => c[0] === 'run' && !c.includes('--detach'));
        expect(nonDetachRuns).toHaveLength(0);

        const serverRmCalls = calls.filter((c) => c[0] === 'rm' && c.includes(serverName));
        expect(serverRmCalls).toHaveLength(1);
      } finally {
        rmSync(fakeDir, { recursive: true, force: true });
      }
    });

    it('removes the server container exactly once when the harness times out', async () => {
      const fakeDir = mkdtempSync(join(tmpdir(), 'sandbox-fake-timeout-'));
      const callsLog = join(fakeDir, 'calls.log');
      const fakeDocker = createFakeDockerScript(fakeDir, callsLog, {
        serverRunning: true,
        harnessHang: true,
      });
      const runner = createSandboxRunner({ root: rootDir, dockerBinary: fakeDocker });

      try {
        const result = await runner.runWithServer({
          server: {
            image: 'node:26-slim',
            command: ['node', '-e', 'setInterval(()=>{},1000)'],
            workspaceDir: validWorkspace,
          },
          harness: {
            image: 'node:26-slim',
            command: ['node', '-e', 'setInterval(()=>{},1000)'],
            workspaceDir: validWorkspace,
            limits: { timeoutMs: 100 },
          },
        });

        expect(result.harness).not.toBeNull();
        expect(result.harness?.timedOut).toBe(true);

        const serverName = readFileSync(join(fakeDir, 'server-name'), 'utf8').trim();
        const calls = readFileSync(callsLog, 'utf8')
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line) as string[]);

        const serverRmCalls = calls.filter((c) => c[0] === 'rm' && c.includes(serverName));
        expect(serverRmCalls).toHaveLength(1);
      } finally {
        rmSync(fakeDir, { recursive: true, force: true });
      }
    });

    it('fails before starting any container when harness input is invalid', async () => {
      const fakeDir = mkdtempSync(join(tmpdir(), 'sandbox-fake-invalid-harness-'));
      const callsLog = join(fakeDir, 'calls.log');
      const fakeDocker = createFakeDockerScript(fakeDir, callsLog, { serverRunning: true });
      const runner = createSandboxRunner({ root: rootDir, dockerBinary: fakeDocker });

      try {
        await expect(
          runner.runWithServer({
            server: {
              image: 'node:26-slim',
              command: ['node', '-e', 'setInterval(()=>{},1000)'],
              workspaceDir: validWorkspace,
            },
            harness: {
              image: '-bad-image',
              command: ['node', '-v'],
              workspaceDir: validWorkspace,
            },
          }),
        ).rejects.toThrow(SandboxInputError);

        expect(existsSync(callsLog)).toBe(false);
      } finally {
        rmSync(fakeDir, { recursive: true, force: true });
      }
    });

    it('caps getLogs at maxBytes without splitting multi-byte UTF-8 characters', async () => {
      const fakeDir = mkdtempSync(join(tmpdir(), 'sandbox-fake-logs-'));
      const callsLog = join(fakeDir, 'calls.log');
      // "a€€" is 1 + 3 + 3 = 7 bytes; capping at 5 bytes must keep "a€" (4 bytes).
      const fakeDocker = createFakeDockerScript(fakeDir, callsLog, {
        serverRunning: true,
        serverLogs: 'a€€',
      });
      const runner = createSandboxRunner({ root: rootDir, dockerBinary: fakeDocker });

      try {
        const container = await runner.startContainer({
          image: 'node:26-slim',
          command: ['node', '-e', 'setInterval(()=>{},1000)'],
          workspaceDir: validWorkspace,
        });
        try {
          const logs = await container.getLogs(5);
          expect(logs.truncated).toBe(true);
          expect(logs.text).toBe('a€');
          expect(logs.text.includes('\uFFFD')).toBe(false);
          expect(Buffer.byteLength(logs.text, 'utf8')).toBeLessThanOrEqual(5);
        } finally {
          await container.stop();
        }
      } finally {
        rmSync(fakeDir, { recursive: true, force: true });
      }
    });
    it('stops the server container when the abort signal fires and settles with timedOut true', async () => {
      const fakeDir = mkdtempSync(join(tmpdir(), 'sandbox-fake-abort-'));
      const callsLog = join(fakeDir, 'calls.log');
      const fakeDocker = createFakeDockerScript(fakeDir, callsLog, {
        serverRunning: true,
        harnessHang: true,
      });
      const runner = createSandboxRunner({ root: rootDir, dockerBinary: fakeDocker });
      const controller = new AbortController();
      setTimeout(() => controller.abort(), 120);

      try {
        const res = await runner.runWithServer({
          server: {
            image: 'node:26-slim',
            command: ['node', '-e', 'setInterval(()=>{},1000)'],
            workspaceDir: validWorkspace,
          },
          harness: {
            image: 'node:26-slim',
            command: ['node', '-e', 'setInterval(()=>{},1000)'],
            workspaceDir: validWorkspace,
            limits: { timeoutMs: 10_000 },
          },
          signal: controller.signal,
        });

        expect(res.harness?.timedOut).toBe(true);

        const serverName = readFileSync(join(fakeDir, 'server-name'), 'utf8').trim();
        const calls = readFileSync(callsLog, 'utf8')
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line) as string[]);

        const serverRmCalls = calls.filter((c) => c[0] === 'rm' && c.includes(serverName));
        expect(serverRmCalls).toHaveLength(1);
      } finally {
        rmSync(fakeDir, { recursive: true, force: true });
      }
    });

    it('starts nothing when signal is already aborted before runWithServer', async () => {
      const fakeDir = mkdtempSync(join(tmpdir(), 'sandbox-fake-preabort-'));
      const callsLog = join(fakeDir, 'calls.log');
      const fakeDocker = createFakeDockerScript(fakeDir, callsLog, {
        serverRunning: true,
      });
      const runner = createSandboxRunner({ root: rootDir, dockerBinary: fakeDocker });
      const controller = new AbortController();
      controller.abort();

      try {
        const res = await runner.runWithServer({
          server: {
            image: 'node:26-slim',
            command: ['node', '-e', 'setInterval(()=>{},1000)'],
            workspaceDir: validWorkspace,
          },
          harness: {
            image: 'node:26-slim',
            command: ['node', '-v'],
            workspaceDir: validWorkspace,
          },
          signal: controller.signal,
        });

        expect(res.harness?.timedOut).toBe(true);
        expect(existsSync(callsLog)).toBe(false);
      } finally {
        rmSync(fakeDir, { recursive: true, force: true });
      }
    });
  });
});
