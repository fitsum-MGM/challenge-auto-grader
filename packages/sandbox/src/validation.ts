import { randomBytes } from 'node:crypto';
import { realpathSync, statSync } from 'node:fs';
import { isAbsolute, sep } from 'node:path';
import {
  SANDBOX_LIMIT_DEFAULTS,
  SANDBOX_LIMIT_MAXIMA,
  SandboxInputError,
  type EffectiveSandboxLimits,
  type SandboxLimits,
  type SandboxNetworkMode,
  type SandboxRunInput,
} from './types.js';

const IMAGE_REGEX = /^[a-z0-9][a-z0-9._/-]{0,100}(:[A-Za-z0-9._-]{1,128})?(@sha256:[a-f0-9]{64})?$/;
const ENV_KEY_REGEX = /^[A-Z_][A-Z0-9_]{0,63}$/;
const CONTAINER_NAME_REGEX = /^grader-sandbox-[a-f0-9]{16}$/;
const MAX_COMMAND_ITEMS = 64;
const MAX_COMMAND_ITEM_CHARS = 4096;
const MAX_COMMAND_TOTAL_BYTES = 32 * 1024;
const MAX_ENV_ENTRIES = 20;
const MAX_ENV_VALUE_CHARS = 4096;
const FSIZE_LIMIT_BYTES = 64 * 1024 * 1024;

function validateAndClampLimit(
  raw: number | undefined,
  defaultValue: number,
  maxValue: number,
  name: string,
  requireInteger: boolean,
): { value: number; clamped: boolean } {
  if (raw === undefined) {
    return { value: defaultValue, clamped: false };
  }
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) {
    throw new SandboxInputError(`Invalid limit ${name}: must be a positive number`);
  }
  if (requireInteger && !Number.isInteger(raw)) {
    throw new SandboxInputError(`Invalid limit ${name}: must be an integer`);
  }
  if (raw > maxValue) {
    return { value: maxValue, clamped: true };
  }
  return { value: raw, clamped: false };
}

/**
 * Validate and clamp sandbox resource limits against defaults and hard maxima.
 */
export function validateAndClampLimits(limits?: SandboxLimits): {
  effective: EffectiveSandboxLimits;
  clamped: boolean;
} {
  const memoryMb = validateAndClampLimit(
    limits?.memoryMb,
    SANDBOX_LIMIT_DEFAULTS.memoryMb,
    SANDBOX_LIMIT_MAXIMA.memoryMb,
    'memoryMb',
    true,
  );
  const cpus = validateAndClampLimit(
    limits?.cpus,
    SANDBOX_LIMIT_DEFAULTS.cpus,
    SANDBOX_LIMIT_MAXIMA.cpus,
    'cpus',
    false,
  );
  const pids = validateAndClampLimit(
    limits?.pids,
    SANDBOX_LIMIT_DEFAULTS.pids,
    SANDBOX_LIMIT_MAXIMA.pids,
    'pids',
    true,
  );
  const timeoutMs = validateAndClampLimit(
    limits?.timeoutMs,
    SANDBOX_LIMIT_DEFAULTS.timeoutMs,
    SANDBOX_LIMIT_MAXIMA.timeoutMs,
    'timeoutMs',
    true,
  );
  const maxOutputBytes = validateAndClampLimit(
    limits?.maxOutputBytes,
    SANDBOX_LIMIT_DEFAULTS.maxOutputBytes,
    SANDBOX_LIMIT_MAXIMA.maxOutputBytes,
    'maxOutputBytes',
    true,
  );
  const tmpfsMb = validateAndClampLimit(
    limits?.tmpfsMb,
    SANDBOX_LIMIT_DEFAULTS.tmpfsMb,
    SANDBOX_LIMIT_MAXIMA.tmpfsMb,
    'tmpfsMb',
    true,
  );

  return {
    effective: {
      memoryMb: memoryMb.value,
      cpus: cpus.value,
      pids: pids.value,
      timeoutMs: timeoutMs.value,
      maxOutputBytes: maxOutputBytes.value,
      tmpfsMb: tmpfsMb.value,
    },
    clamped:
      memoryMb.clamped ||
      cpus.clamped ||
      pids.clamped ||
      timeoutMs.clamped ||
      maxOutputBytes.clamped ||
      tmpfsMb.clamped,
  };
}

/**
 * Validate sandbox networkMode, defaulting to { kind: 'none' }.
 */
export function validateNetworkMode(networkMode?: SandboxNetworkMode): SandboxNetworkMode {
  if (networkMode === undefined) {
    return { kind: 'none' };
  }
  if (typeof networkMode !== 'object' || networkMode === null) {
    throw new SandboxInputError('Invalid sandbox networkMode');
  }
  if (networkMode.kind === 'none') {
    return { kind: 'none' };
  }
  if (
    networkMode.kind === 'container' &&
    typeof networkMode.name === 'string' &&
    CONTAINER_NAME_REGEX.test(networkMode.name)
  ) {
    return { kind: 'container', name: networkMode.name };
  }
  throw new SandboxInputError('Invalid sandbox networkMode');
}

/**
 * Validate image, command, env, workspaceDir (must resolve inside realRoot), networkMode, and limits.
 */
export function validateRunInput(
  input: SandboxRunInput,
  realRoot: string,
): { realWorkspaceDir: string; effectiveLimits: EffectiveSandboxLimits; clamped: boolean } {
  validateNetworkMode(input.networkMode);
  if (
    typeof input.image !== 'string' ||
    input.image.startsWith('-') ||
    input.image.includes('..') ||
    !IMAGE_REGEX.test(input.image)
  ) {
    throw new SandboxInputError('Invalid sandbox image reference');
  }

  if (!Array.isArray(input.command) || input.command.length === 0) {
    throw new SandboxInputError('Sandbox command must be a non-empty array');
  }
  if (input.command.length > MAX_COMMAND_ITEMS) {
    throw new SandboxInputError(`Sandbox command exceeds ${MAX_COMMAND_ITEMS} items`);
  }

  let totalCommandBytes = 0;
  for (const item of input.command) {
    if (
      typeof item !== 'string' ||
      item.length === 0 ||
      item.length > MAX_COMMAND_ITEM_CHARS ||
      item.includes('\0')
    ) {
      throw new SandboxInputError('Invalid sandbox command item');
    }
    totalCommandBytes += Buffer.byteLength(item, 'utf8');
    if (totalCommandBytes > MAX_COMMAND_TOTAL_BYTES) {
      throw new SandboxInputError('Sandbox command exceeds maximum total byte length');
    }
  }

  if (input.env !== undefined) {
    const entries = Object.entries(input.env);
    if (entries.length > MAX_ENV_ENTRIES) {
      throw new SandboxInputError(`Sandbox env exceeds ${MAX_ENV_ENTRIES} entries`);
    }
    for (const [key, value] of entries) {
      if (!ENV_KEY_REGEX.test(key)) {
        throw new SandboxInputError('Invalid sandbox env key');
      }
      if (typeof value !== 'string' || value.length > MAX_ENV_VALUE_CHARS || value.includes('\0')) {
        throw new SandboxInputError('Invalid sandbox env value');
      }
    }
  }

  if (
    typeof input.workspaceDir !== 'string' ||
    input.workspaceDir.length === 0 ||
    input.workspaceDir.includes('\0') ||
    !isAbsolute(input.workspaceDir) ||
    input.workspaceDir.split(/[\\/]/).includes('..')
  ) {
    throw new SandboxInputError('Invalid sandbox workspaceDir');
  }

  let realWorkspaceDir: string;
  try {
    realWorkspaceDir = realpathSync(input.workspaceDir);
    const stat = statSync(realWorkspaceDir);
    if (!stat.isDirectory()) {
      throw new SandboxInputError('Sandbox workspaceDir is not a directory');
    }
  } catch (err: unknown) {
    if (err instanceof SandboxInputError) {
      throw err;
    }
    throw new SandboxInputError('Sandbox workspaceDir does not exist');
  }

  const rootPrefix = realRoot === sep ? sep : `${realRoot}${sep}`;
  if (realWorkspaceDir !== realRoot && !realWorkspaceDir.startsWith(rootPrefix)) {
    throw new SandboxInputError('Sandbox workspaceDir resolves outside root');
  }

  const { effective, clamped } = validateAndClampLimits(input.limits);
  return { realWorkspaceDir, effectiveLimits: effective, clamped };
}

/**
 * Generate a unique container name with the grader-sandbox- prefix.
 */
export function generateContainerName(): string {
  return `grader-sandbox-${randomBytes(8).toString('hex')}`;
}

/**
 * Build a minimal environment for invoking the docker CLI without leaking host secrets.
 */
export function buildDockerEnv(sourceEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  if (typeof sourceEnv.PATH === 'string') {
    env.PATH = sourceEnv.PATH;
  }
  if (typeof sourceEnv.HOME === 'string') {
    env.HOME = sourceEnv.HOME;
  }
  if (typeof sourceEnv.DOCKER_HOST === 'string') {
    env.DOCKER_HOST = sourceEnv.DOCKER_HOST;
  }
  return env;
}

export interface BuildDockerArgsOptions {
  detach?: boolean;
}

/**
 * Pure helper returning Docker CLI arguments after the subcommand ("run" or "create").
 */
export function buildDockerArgs(
  input: SandboxRunInput,
  containerName: string,
  options?: BuildDockerArgsOptions,
): string[] {
  const { effective } = validateAndClampLimits(input.limits);
  const networkMode = validateNetworkMode(input.networkMode);
  const networkValue = networkMode.kind === 'container' ? `container:${networkMode.name}` : 'none';

  const args: string[] = [
    '--name',
    containerName,
    '--label',
    'grader.sandbox=1',
    '--network',
    networkValue,
    '--read-only',
    '--cap-drop',
    'ALL',
    '--security-opt',
    'no-new-privileges',
    '--pids-limit',
    String(effective.pids),
    '--memory',
    `${effective.memoryMb}m`,
    '--memory-swap',
    `${effective.memoryMb}m`,
    '--cpus',
    String(effective.cpus),
    '--ulimit',
    'nofile=256:256',
    '--ulimit',
    'core=0',
    '--ulimit',
    `fsize=${FSIZE_LIMIT_BYTES}`,
    '--tmpfs',
    `/tmp:rw,noexec,nosuid,nodev,size=${effective.tmpfsMb}m`,
    '--user',
    '65534:65534',
    '--ipc',
    'none',
    '--init',
    '--pull',
    'never',
    '--mount',
    `type=bind,src=${input.workspaceDir},dst=/workspace,readonly`,
    '--workdir',
    '/workspace',
  ];

  if (options?.detach) {
    args.push('--detach');
  }

  if (input.env) {
    for (const [key, value] of Object.entries(input.env)) {
      args.push('--env', `${key}=${value}`);
    }
  }

  args.push(input.image, ...input.command);
  return args;
}
