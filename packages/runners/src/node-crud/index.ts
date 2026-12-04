import { execFile } from 'node:child_process';
import { lstatSync, readFileSync, rmSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { buildDockerEnv, type SandboxLimits, type SandboxRunner } from '@grader/sandbox';
import { ReportError, parseHarnessReport, summarizeReport } from '../report.js';
import {
  createFinding,
  type ChallengeRunner,
  type Finding,
  type RunnerInput,
  type RunnerResult,
} from '../runner.js';
import { analyzeNodeCrudWorkspace } from './analyze.js';

const execFileAsync = promisify(execFile);
const MAX_PACKAGE_JSON_BYTES = 256 * 1024;
const HARNESS_TIMEOUT_MS = 90_000;

export interface CreateNodeCrudRunnerOptions {
  sandbox: SandboxRunner;
  harnessDir: string;
  depsImage: string;
  harnessImage: string;
  expectedPort: number;
  templateDependencies: readonly string[];
  limits?: SandboxLimits;
  imageExists?: (image: string) => Promise<boolean>;
  dockerBinary?: string;
}

function collectPackageDependencyNames(pkgJson: unknown): string[] {
  if (typeof pkgJson !== 'object' || pkgJson === null || Array.isArray(pkgJson)) {
    return [];
  }
  const obj = pkgJson as Record<string, unknown>;
  const names = new Set<string>();
  for (const field of [
    'dependencies',
    'devDependencies',
    'optionalDependencies',
    'peerDependencies',
  ]) {
    const section = obj[field];
    if (typeof section === 'object' && section !== null && !Array.isArray(section)) {
      for (const key of Object.keys(section)) {
        names.add(key);
      }
    }
  }
  return Array.from(names);
}

function inspectAndCleanWorkspace(
  workspaceDir: string,
  templateDeps: ReadonlySet<string>,
): { findings: Finding[]; hasEntry: boolean } {
  const findings: Finding[] = [];

  const nodeModulesPath = join(workspaceDir, 'node_modules');
  try {
    const nmStat = lstatSync(nodeModulesPath);
    if (nmStat.isSymbolicLink()) {
      unlinkSync(nodeModulesPath);
    } else {
      rmSync(nodeModulesPath, { recursive: true, force: true });
    }
    findings.push({ code: 'committed_node_modules', level: 'warning' });
  } catch {
    // No committed node_modules present.
  }

  const pkgPath = join(workspaceDir, 'package.json');
  try {
    const pkgStat = lstatSync(pkgPath);
    if (pkgStat.isFile() && pkgStat.size <= MAX_PACKAGE_JSON_BYTES) {
      const raw = readFileSync(pkgPath, 'utf8');
      const parsed: unknown = JSON.parse(raw);
      const depNames = collectPackageDependencyNames(parsed);
      const extraDeps = depNames.filter((name) => !templateDeps.has(name));
      if (extraDeps.length > 0) {
        const { finding } = createFinding({
          code: 'extra_dependency',
          level: 'warning',
          items: extraDeps,
        });
        findings.push(finding);
      }
    }
  } catch {
    // Ignore missing, oversized, or invalid package.json.
  }

  let hasEntry: boolean;
  try {
    const entryStat = lstatSync(join(workspaceDir, 'index.js'));
    hasEntry = entryStat.isFile();
  } catch {
    hasEntry = false;
  }

  if (!hasEntry) {
    findings.push({ code: 'missing_entry', level: 'error' });
  }

  return { findings, hasEntry };
}

/**
 * Create the ChallengeRunner for the node-crud challenge.
 */
export function createNodeCrudRunner(options: CreateNodeCrudRunnerOptions): ChallengeRunner {
  const templateDeps = new Set(options.templateDependencies);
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

  async function run(input: RunnerInput): Promise<RunnerResult> {
    const depsOk = await checkImageExists(options.depsImage);
    const harnessOk = depsOk ? await checkImageExists(options.harnessImage) : false;
    if (!depsOk || !harnessOk) {
      return {
        outcome: 'error',
        report: null,
        findings: [],
        errorCode: 'image_missing',
      };
    }

    const { findings, hasEntry } = inspectAndCleanWorkspace(input.workspaceDir, templateDeps);
    if (!hasEntry) {
      input.logger?.info(
        { runner: 'node-crud', outcome: 'completed', findingsCount: findings.length },
        'Node CRUD run skipped due to missing entry',
      );
      return {
        outcome: 'completed',
        report: null,
        findings,
      };
    }

    let sandboxOut;
    try {
      sandboxOut = await options.sandbox.runWithServer({
        server: {
          image: options.depsImage,
          command: ['node', 'index.js'],
          workspaceDir: input.workspaceDir,
          env: {
            PORT: String(options.expectedPort),
            NODE_ENV: 'production',
          },
          limits: {
            ...options.limits,
            memoryMb: options.limits?.memoryMb ?? 256,
            pids: options.limits?.pids ?? 128,
          },
        },
        harness: {
          image: options.harnessImage,
          command: ['node', 'run.js'],
          workspaceDir: options.harnessDir,
          env: {
            HARNESS_PORT: String(options.expectedPort),
          },
          limits: {
            timeoutMs: HARNESS_TIMEOUT_MS,
          },
        },
        signal: input.signal,
      });
    } catch {
      findings.push({ code: 'harness_failed', level: 'error' });
      return {
        outcome: 'error',
        report: null,
        findings,
        errorCode: 'sandbox_error',
      };
    }

    const serverStatus = {
      exitedEarly: sandboxOut.server.exitedEarly,
      exitCode: sandboxOut.server.exitCode,
      oomKilled: sandboxOut.server.oomKilled,
    };

    if (sandboxOut.server.exitedEarly) {
      findings.push({ code: 'server_exited_early', level: 'error' });
    }
    if (sandboxOut.server.oomKilled) {
      findings.push({ code: 'server_out_of_memory', level: 'error' });
    }

    if (sandboxOut.harness?.timedOut) {
      findings.push({ code: 'harness_timeout', level: 'error' });
      input.logger?.warn(
        {
          runner: 'node-crud',
          outcome: 'timed_out',
          findingsCount: findings.length,
          exitedEarly: serverStatus.exitedEarly,
          oomKilled: serverStatus.oomKilled,
        },
        'Node CRUD harness timed out',
      );
      return {
        outcome: 'timed_out',
        report: null,
        findings,
        server: serverStatus,
      };
    }

    if (!sandboxOut.harness || sandboxOut.harness.exitCode !== 0) {
      if (
        !serverStatus.exitedEarly &&
        serverStatus.exitCode !== null &&
        serverStatus.exitCode !== 0
      ) {
        findings.push({ code: 'server_exited_early', level: 'error' });
      }
      findings.push({ code: 'harness_failed', level: 'error' });
      return {
        outcome: 'completed',
        report: null,
        findings,
        server: serverStatus,
      };
    }

    let report;
    try {
      report = parseHarnessReport(sandboxOut.harness.stdout);
    } catch (err: unknown) {
      if (err instanceof ReportError) {
        findings.push({ code: 'harness_failed', level: 'error' });
      } else {
        findings.push({ code: 'harness_failed', level: 'error' });
      }
      return {
        outcome: 'completed',
        report: null,
        findings,
        server: serverStatus,
      };
    }

    if (!report.serverReady) {
      findings.push({ code: 'server_not_listening', level: 'error' });
      if (
        !serverStatus.exitedEarly &&
        serverStatus.exitCode !== null &&
        serverStatus.exitCode !== 0
      ) {
        findings.push({ code: 'server_exited_early', level: 'error' });
      }
    }
    if (report.port !== null && report.port !== options.expectedPort) {
      findings.push({ code: 'wrong_port', level: 'warning' });
    }

    const summary = summarizeReport(report);
    input.logger?.info(
      {
        runner: 'node-crud',
        outcome: 'completed',
        serverReady: report.serverReady,
        testsTotal: summary.total,
        testsPassed: summary.passed,
        findingsCount: findings.length,
        exitedEarly: serverStatus.exitedEarly,
        oomKilled: serverStatus.oomKilled,
      },
      'Node CRUD run completed',
    );

    return {
      outcome: 'completed',
      report,
      findings,
      server: serverStatus,
    };
  }

  return {
    id: 'node-crud',
    run,
    analyze: analyzeNodeCrudWorkspace,
  };
}
