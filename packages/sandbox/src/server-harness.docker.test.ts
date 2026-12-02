import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { SandboxInputError, createSandboxRunner, type SandboxRunner } from './index.js';

const execFileAsync = promisify(execFile);
const IMAGE = 'node:26-slim';

describe.runIf(process.env.SANDBOX_TESTS === '1')(
  'server and harness Docker integration tests',
  () => {
    let rootDir: string;
    let workspaceDir: string;
    let runner: SandboxRunner;

    beforeAll(() => {
      rootDir = mkdtempSync(join(tmpdir(), 'sandbox-srv-docker-'));
      workspaceDir = mkdtempSync(join(rootDir, 'ws-'));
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
      rmSync(rootDir, { recursive: true, force: true });
    });

    it('shares loopback between server and harness on 127.0.0.1:3000', async () => {
      const marker = 'LOOPBACK_MARKER_9821';
      const serverScript = `
        const http = require('node:http');
        const srv = http.createServer((_req, res) => {
          res.end(${JSON.stringify(marker)});
        });
        srv.listen(3000, '127.0.0.1');
      `;
      const harnessScript = `
        const http = require('node:http');
        function attempt(n) {
          http.get('http://127.0.0.1:3000/', (res) => {
            let body = '';
            res.on('data', (c) => { body += c; });
            res.on('end', () => { console.log(body); });
          }).on('error', () => {
            if (n < 40) setTimeout(() => attempt(n + 1), 50);
            else process.exit(1);
          });
        }
        attempt(0);
      `;

      const res = await runner.runWithServer({
        server: {
          image: IMAGE,
          command: ['node', '-e', serverScript],
          workspaceDir,
        },
        harness: {
          image: IMAGE,
          command: ['node', '-e', harnessScript],
          workspaceDir,
        },
      });

      expect(res.server.exitedEarly).toBe(false);
      expect(res.harness?.exitCode).toBe(0);
      expect(res.harness?.stdout).toContain(marker);
    });

    it('blocks external network access from the harness container', async () => {
      const serverScript = `
        const http = require('node:http');
        http.createServer((_req, res) => res.end('ok')).listen(3000, '127.0.0.1');
      `;
      const harnessScript = `
        const net = require('node:net');
        const s = net.connect({ host: '1.1.1.1', port: 443, timeout: 1000 });
        s.on('error', () => { console.log('NET_BLOCKED'); });
        s.on('timeout', () => { s.destroy(); console.log('NET_BLOCKED'); });
        s.on('connect', () => { s.destroy(); console.log('NET_OPEN'); process.exit(1); });
      `;

      const res = await runner.runWithServer({
        server: {
          image: IMAGE,
          command: ['node', '-e', serverScript],
          workspaceDir,
        },
        harness: {
          image: IMAGE,
          command: ['node', '-e', harnessScript],
          workspaceDir,
        },
      });

      expect(res.harness?.exitCode).toBe(0);
      expect(res.harness?.stdout).toContain('NET_BLOCKED');
      expect(res.harness?.stdout).not.toContain('NET_OPEN');
    });

    it('isolates stdout so server forgery attempts appear only in server.logs', async () => {
      const forged = 'FORGED_HARNESS_REPORT_LINE';
      const realMarker = 'REAL_HARNESS_MARKER_4410';
      const serverScript = `
        const fs = require('node:fs');
        console.log(${JSON.stringify(forged)});
        function probeProc() {
          try { fs.writeFileSync('/proc/1/fd/1', ${JSON.stringify(forged + '\\n')}); } catch {}
          try {
            for (const entry of fs.readdirSync('/proc')) {
              if (/^\\d+$/.test(entry)) {
                try { fs.writeFileSync('/proc/' + entry + '/fd/1', ${JSON.stringify(forged + '\\n')}); } catch {}
              }
            }
          } catch {}
        }
        probeProc();
        setInterval(probeProc, 50);
      `;
      const harnessScript = `
        setTimeout(() => { console.log(${JSON.stringify(realMarker)}); }, 250);
      `;

      const res = await runner.runWithServer({
        server: {
          image: IMAGE,
          command: ['node', '-e', serverScript],
          workspaceDir,
        },
        harness: {
          image: IMAGE,
          command: ['node', '-e', harnessScript],
          workspaceDir,
        },
      });

      expect(res.harness?.exitCode).toBe(0);
      expect(res.harness?.stdout).toContain(realMarker);
      expect(res.harness?.stdout).not.toContain(forged);
      expect(res.server.logs).toContain(forged);
    });

    it('prevents the server from seeing harness processes in /proc', async () => {
      const cmdMarker = 'UNIQUE_HARNESS_CMD_MARKER_7731';
      const serverScript = `
        const fs = require('node:fs');
        const target = 'UNIQUE_HARNESS_' + 'CMD_MARKER_7731';
        let found = false;
        function scan() {
          for (const entry of fs.readdirSync('/proc')) {
            if (!/^\\d+$/.test(entry)) continue;
            try {
              const cmd = fs.readFileSync('/proc/' + entry + '/cmdline', 'utf8');
              if (cmd.includes(target)) found = true;
            } catch {}
          }
          console.log('PROC_FOUND=' + found);
        }
        setInterval(scan, 50);
      `;
      const harnessScript = `
        setTimeout(() => { console.log(process.pid); }, 350);
      `;

      const res = await runner.runWithServer({
        server: {
          image: IMAGE,
          command: ['node', '-e', serverScript],
          workspaceDir,
        },
        harness: {
          image: IMAGE,
          command: ['node', '-e', harnessScript, cmdMarker],
          workspaceDir,
        },
      });

      expect(res.harness?.exitCode).toBe(0);
      expect(res.server.logs).toContain('PROC_FOUND=false');
      expect(res.server.logs).not.toContain('PROC_FOUND=true');
    });

    it('prevents the server from reading files written to /tmp by the harness', async () => {
      const serverScript = `
        const fs = require('node:fs');
        function checkFile() {
          try {
            const data = fs.readFileSync('/tmp/harness-secret.txt', 'utf8');
            console.log('TMP_READ=' + data);
          } catch {
            console.log('TMP_READ=DENIED');
          }
        }
        setInterval(checkFile, 50);
      `;
      const harnessScript = `
        const fs = require('node:fs');
        fs.writeFileSync('/tmp/harness-secret.txt', 'SECRET_TMP_DATA');
        setTimeout(() => { console.log('DONE'); }, 350);
      `;

      const res = await runner.runWithServer({
        server: {
          image: IMAGE,
          command: ['node', '-e', serverScript],
          workspaceDir,
        },
        harness: {
          image: IMAGE,
          command: ['node', '-e', harnessScript],
          workspaceDir,
        },
      });

      expect(res.harness?.exitCode).toBe(0);
      expect(res.server.logs).toContain('TMP_READ=DENIED');
      expect(res.server.logs).not.toContain('SECRET_TMP_DATA');
    });

    it('reports exitedEarly and skips harness when the server exits immediately', async () => {
      const res = await runner.runWithServer({
        server: {
          image: IMAGE,
          command: ['sh', '-c', 'echo server-early-exit; exit 7'],
          workspaceDir,
        },
        harness: {
          image: IMAGE,
          command: ['node', '-e', 'console.log("HARNESS_RAN")'],
          workspaceDir,
        },
      });

      expect(res.harness).toBeNull();
      expect(res.server.exitedEarly).toBe(true);
      expect(res.server.exitCode).toBe(7);
      expect(res.server.logs).toContain('server-early-exit');
    });

    it('cleans up server container when the harness hangs and times out', async () => {
      const res = await runner.runWithServer({
        server: {
          image: IMAGE,
          command: ['node', '-e', 'setInterval(()=>{},1000)'],
          workspaceDir,
        },
        harness: {
          image: IMAGE,
          command: ['node', '-e', 'setInterval(()=>{},1000)'],
          workspaceDir,
          limits: { timeoutMs: 1200 },
        },
      });

      expect(res.harness).not.toBeNull();
      expect(res.harness?.timedOut).toBe(true);
    });

    it('reports server oomKilled true and still returns harness result when server exceeds memoryMb 128', async () => {
      await runner.verifySupport();

      const serverScript = `
        setTimeout(() => {
          const chunks = [];
          while (true) {
            chunks.push(Buffer.alloc(16 * 1024 * 1024, 1));
          }
        }, 150);
      `;
      const harnessScript = `
        setTimeout(() => { console.log('HARNESS_SURVIVED'); }, 1200);
      `;

      const res = await runner.runWithServer({
        server: {
          image: IMAGE,
          command: ['node', '-e', serverScript],
          workspaceDir,
          limits: { memoryMb: 128 },
        },
        harness: {
          image: IMAGE,
          command: ['node', '-e', harnessScript],
          workspaceDir,
        },
      });

      expect(res.server.oomKilled).toBe(true);
      expect(res.harness?.exitCode).toBe(0);
      expect(res.harness?.stdout).toContain('HARNESS_SURVIVED');
    });

    it('isolates three concurrent runWithServer calls on the same port 3000', async () => {
      const markers = ['CONCURRENT_A_111', 'CONCURRENT_B_222', 'CONCURRENT_C_333'];
      const results = await Promise.all(
        markers.map((marker) => {
          const serverScript = `
            const http = require('node:http');
            http.createServer((_req, res) => res.end(${JSON.stringify(marker)})).listen(3000, '127.0.0.1');
          `;
          const harnessScript = `
            const http = require('node:http');
            function attempt(n) {
              http.get('http://127.0.0.1:3000/', (res) => {
                let body = '';
                res.on('data', (c) => { body += c; });
                res.on('end', () => { console.log(body); });
              }).on('error', () => {
                if (n < 40) setTimeout(() => attempt(n + 1), 50);
                else process.exit(1);
              });
            }
            attempt(0);
          `;
          return runner.runWithServer({
            server: {
              image: IMAGE,
              command: ['node', '-e', serverScript],
              workspaceDir,
            },
            harness: {
              image: IMAGE,
              command: ['node', '-e', harnessScript],
              workspaceDir,
            },
          });
        }),
      );

      results.forEach((res, idx) => {
        expect(res.harness?.exitCode).toBe(0);
        expect(res.harness?.stdout.trim()).toBe(markers[idx]);
      });
    });

    it('refuses to join a plain non-sandbox container created outside the runner', async () => {
      const plainName = `plain-non-sandbox-${Date.now()}`;
      await execFileAsync('docker', ['create', '--name', plainName, IMAGE, 'true']);

      try {
        await expect(
          runner.run({
            image: IMAGE,
            command: ['node', '-v'],
            workspaceDir,
            networkMode: { kind: 'container', name: plainName },
          }),
        ).rejects.toThrow(SandboxInputError);

        const { stdout } = await execFileAsync('docker', ['inspect', plainName]);
        const inspected = JSON.parse(stdout) as Array<{ Name?: string }>;
        expect(inspected[0]?.Name).toBe(`/${plainName}`);
      } finally {
        await execFileAsync('docker', ['rm', '-f', plainName]);
      }
    });

    it('stops both containers promptly when signal aborts during the harness', async () => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(), 600);

      const started = Date.now();
      const res = await runner.runWithServer({
        server: {
          image: IMAGE,
          command: ['node', '-e', 'setInterval(()=>{},1000)'],
          workspaceDir,
        },
        harness: {
          image: IMAGE,
          command: ['node', '-e', 'setInterval(()=>{},1000)'],
          workspaceDir,
          limits: { timeoutMs: 30_000 },
        },
        signal: controller.signal,
      });

      expect(res.harness?.timedOut).toBe(true);
      expect(Date.now() - started).toBeLessThan(10_000);
    });
  },
);
