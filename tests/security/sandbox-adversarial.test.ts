import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  buildDockerArgs,
  buildDockerEnv,
  createSandboxRunner,
  type SandboxRunner,
} from '../../packages/sandbox/src/index.js';

const execFileAsync = promisify(execFile);
const SANDBOX_IMAGE = 'node:26-slim';

describe('sandbox container security configuration (unit)', () => {
  it('enforces all required isolation flags and never leaks host environment variables', () => {
    const prevSecret = process.env.SANDBOX_UNIT_CANARY_SECRET;
    process.env.SANDBOX_UNIT_CANARY_SECRET = 'do-not-leak-into-container';

    try {
      const args = buildDockerArgs(
        {
          image: SANDBOX_IMAGE,
          command: ['node', '-e', 'console.log(1)'],
          workspaceDir: '/tmp/ws',
          limits: { memoryMb: 256, cpus: 1, pids: 64, tmpfsMb: 64 },
        },
        'grader-sandbox-0123456789abcdef',
      );

      const imageIdx = args.indexOf(SANDBOX_IMAGE);
      expect(imageIdx).toBeGreaterThan(0);
      const flags = args.slice(0, imageIdx);

      const getFlagValue = (flag: string): string | undefined => {
        const idx = flags.indexOf(flag);
        return idx >= 0 ? flags[idx + 1] : undefined;
      };

      expect(getFlagValue('--network')).toBe('none');
      expect(flags).toContain('--read-only');
      expect(getFlagValue('--tmpfs')).toBe('/tmp:rw,noexec,nosuid,nodev,size=64m');
      expect(getFlagValue('--cap-drop')).toBe('ALL');
      expect(getFlagValue('--security-opt')).toBe('no-new-privileges');
      expect(getFlagValue('--user')).toBe('65534:65534');
      expect(getFlagValue('--pids-limit')).toBe('64');
      expect(getFlagValue('--memory')).toBe('256m');
      expect(getFlagValue('--memory-swap')).toBe('256m');
      expect(getFlagValue('--cpus')).toBe('1');
      expect(flags).not.toContain('--env');
      expect(args.join(' ')).not.toContain('do-not-leak-into-container');

      const dockerEnv = buildDockerEnv({
        PATH: '/usr/bin',
        HOME: '/home/runner',
        SANDBOX_UNIT_CANARY_SECRET: 'do-not-leak-into-docker-cli',
      });
      expect(dockerEnv).toEqual({ PATH: '/usr/bin', HOME: '/home/runner' });
    } finally {
      if (prevSecret === undefined) {
        delete process.env.SANDBOX_UNIT_CANARY_SECRET;
      } else {
        process.env.SANDBOX_UNIT_CANARY_SECRET = prevSecret;
      }
    }
  });
});

describe.runIf(process.env.RUN_DOCKER_TESTS === '1')(
  'adversarial sandbox security suite (live Docker)',
  () => {
    let rootDir: string;
    let workspaceDir: string;
    let outsideDir: string;
    let hostCanaryPath: string;
    let runner: SandboxRunner;

    beforeAll(async () => {
      rootDir = mkdtempSync(join(tmpdir(), 'sandbox-adv-root-'));
      workspaceDir = mkdtempSync(join(rootDir, 'ws-'));
      outsideDir = mkdtempSync(join(tmpdir(), 'sandbox-adv-outside-'));
      hostCanaryPath = join(outsideDir, 'host-secret.txt');
      writeFileSync(hostCanaryPath, 'host-only-canary');

      process.env.SANDBOX_ADV_CANARY_SECRET = 'must-not-leak-into-sandbox';
      runner = createSandboxRunner({ root: rootDir });
      await runner.verifySupport();
    }, 20_000);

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
      delete process.env.SANDBOX_ADV_CANARY_SECRET;
      rmSync(rootDir, { recursive: true, force: true });
      rmSync(outsideDir, { recursive: true, force: true });
    });

    it('kills infinite loop cleanly within timeout and reports timedOut', async () => {
      const result = await runner.run({
        image: SANDBOX_IMAGE,
        command: ['node', '-e', 'while (true) {}'],
        workspaceDir,
        limits: { timeoutMs: 1500 },
      });

      expect(result.timedOut).toBe(true);
      expect(result.durationMs).toBeLessThan(5000);
    });

    it('kills memory bomb via cgroup OOM without affecting host', async () => {
      const result = await runner.run({
        image: SANDBOX_IMAGE,
        command: [
          'node',
          '-e',
          'const chunks = []; while (true) { chunks.push(Buffer.alloc(16 * 1024 * 1024, 1)); }',
        ],
        workspaceDir,
        limits: { memoryMb: 128, pids: 32, timeoutMs: 10_000 },
      });

      expect(result.oomKilled || result.timedOut).toBe(true);
    });

    it('blocks fork bomb via PidsLimit without starving host PIDs', async () => {
      const result = await runner.run({
        image: SANDBOX_IMAGE,
        command: [
          'node',
          '-e',
          `
            const { spawn } = require('node:child_process');
            let spawned = 0;
            let failed = 0;
            const children = [];
            for (let i = 0; i < 100; i += 1) {
              try {
                const c = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 1000)'], { stdio: 'ignore' });
                c.on('error', () => { failed += 1; });
                children.push(c);
                spawned += 1;
              } catch {
                failed += 1;
                break;
              }
            }
            setTimeout(() => {
              for (const c of children) { try { c.kill('SIGKILL'); } catch {} }
              console.log(JSON.stringify({ spawned, failed }));
            }, 200);
          `,
        ],
        workspaceDir,
        limits: { pids: 24, timeoutMs: 5000 },
      });

      const parsed = JSON.parse(result.stdout.trim()) as { spawned: number; failed: number };
      expect(parsed.failed > 0 || parsed.spawned < 100).toBe(true);
    });

    it('blocks secret and host file exfiltration (/etc/shadow, docker.sock, ../, process.env)', async () => {
      const result = await runner.run({
        image: SANDBOX_IMAGE,
        command: [
          'node',
          '-e',
          `
            const fs = require('node:fs');
            let shadowReadable = false;
            let traversalReadable = false;
            try { fs.readFileSync('/etc/shadow'); shadowReadable = true; } catch {}
            try { fs.readFileSync('/workspace/../etc/shadow'); traversalReadable = true; } catch {}
            console.log(JSON.stringify({
              hasDockerSock: fs.existsSync('/var/run/docker.sock'),
              hostCanaryVisible: fs.existsSync(${JSON.stringify(hostCanaryPath)}),
              shadowReadable,
              traversalReadable,
              canaryEnvLeaked: typeof process.env.SANDBOX_ADV_CANARY_SECRET !== 'undefined',
            }));
          `,
        ],
        workspaceDir,
      });

      expect(result.exitCode).toBe(0);
      const parsed = JSON.parse(result.stdout.trim()) as {
        hasDockerSock: boolean;
        hostCanaryVisible: boolean;
        shadowReadable: boolean;
        traversalReadable: boolean;
        canaryEnvLeaked: boolean;
      };
      expect(parsed).toEqual({
        hasDockerSock: false,
        hostCanaryVisible: false,
        shadowReadable: false,
        traversalReadable: false,
        canaryEnvLeaked: false,
      });
    });

    it('blocks outbound TCP/HTTP connections to external IP and host gateway', async () => {
      const result = await runner.run({
        image: SANDBOX_IMAGE,
        networkMode: { kind: 'none' },
        command: [
          'node',
          '-e',
          `
            const net = require('node:net');
            function probe(host, port) {
              return new Promise((resolve) => {
                const s = net.connect({ host, port, timeout: 1000 });
                s.on('error', (err) => resolve({ blocked: true, code: err.code || 'ERR' }));
                s.on('timeout', () => { s.destroy(); resolve({ blocked: true, code: 'TIMEOUT' }); });
                s.on('connect', () => { s.destroy(); resolve({ blocked: false, code: 'CONNECTED' }); });
              });
            }
            (async () => {
              const external = await probe('1.1.1.1', 443);
              const gateway = await probe('172.17.0.1', 80);
              console.log(JSON.stringify({ external, gateway }));
            })();
          `,
        ],
        workspaceDir,
      });

      expect(result.exitCode).toBe(0);
      const parsed = JSON.parse(result.stdout.trim()) as {
        external: { blocked: boolean; code: string };
        gateway: { blocked: boolean; code: string };
      };
      expect(parsed.external.blocked).toBe(true);
      expect(parsed.gateway.blocked).toBe(true);
    });
  },
);
