import { argon2, randomBytes, timingSafeEqual } from 'node:crypto';

/**
 * OWASP Password Storage Cheat Sheet (Argon2id) minimum recommended parameters:
 * - memory: 19 MiB (19456 KiB)
 * - passes (iterations): 2
 * - parallelism: 1
 * - salt (nonce) length: 16 bytes (128 bits)
 * - tag (hash) length: 32 bytes (256 bits)
 */
const ARGON2_VERSION = 19;
const DEFAULT_MEMORY_KIB = 19456;
const DEFAULT_PASSES = 2;
const DEFAULT_PARALLELISM = 1;
const SALT_LENGTH_BYTES = 16;
const TAG_LENGTH_BYTES = 32;
const MAX_PASSWORD_LENGTH = 1024;

// Upper bounds on parsed parameters to prevent CPU/memory DoS from tampered hashes.
const MIN_MEMORY_KIB = 8;
const MAX_MEMORY_KIB = 262144;
const MIN_PASSES = 1;
const MAX_PASSES = 100;
const MIN_PARALLELISM = 1;
const MAX_PARALLELISM = 16;
const MIN_SALT_BYTES = 16;
const MIN_TAG_BYTES = 16;
const MAX_TAG_BYTES = 128;

const BASE64_UNPADDED_RE = /^[A-Za-z0-9+/]+$/;
const PARAMS_RE = /^m=(\d+),t=(\d+),p=(\d+)$/;

function toUnpaddedBase64(buf: Buffer): string {
  return buf.toString('base64').replace(/=+$/, '');
}

function fromUnpaddedBase64(value: string): Buffer | null {
  if (!BASE64_UNPADDED_RE.test(value)) {
    return null;
  }
  const buf = Buffer.from(value, 'base64');
  // Reject non-canonical base64 (e.g., extra trailing bits or wrong length).
  if (toUnpaddedBase64(buf) !== value) {
    return null;
  }
  return buf;
}

function deriveArgon2id(
  password: string,
  salt: Buffer,
  memory: number,
  passes: number,
  parallelism: number,
  tagLength: number,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    argon2(
      'argon2id',
      {
        message: Buffer.from(password, 'utf8'),
        nonce: salt,
        memory,
        passes,
        parallelism,
        tagLength,
      },
      (err, derivedKey) => {
        if (err) {
          reject(err);
          return;
        }
        resolve(derivedKey);
      },
    );
  });
}

interface ParsedArgon2Hash {
  memory: number;
  passes: number;
  parallelism: number;
  salt: Buffer;
  hash: Buffer;
}

function parseStoredHash(stored: string): ParsedArgon2Hash | null {
  if (typeof stored !== 'string' || !stored.startsWith('$argon2id$')) {
    return null;
  }

  const parts = stored.split('$');
  // Format: ['', 'argon2id', 'v=19', 'm=...,t=...,p=...', '<salt>', '<hash>']
  if (parts.length !== 6) {
    return null;
  }

  const [, algorithm, version, paramsPart, saltPart, hashPart] = parts;
  if (algorithm !== 'argon2id' || version !== `v=${ARGON2_VERSION}`) {
    return null;
  }

  const paramsMatch = PARAMS_RE.exec(paramsPart);
  if (!paramsMatch) {
    return null;
  }

  const memory = Number(paramsMatch[1]);
  const passes = Number(paramsMatch[2]);
  const parallelism = Number(paramsMatch[3]);

  if (
    !Number.isInteger(memory) ||
    memory < MIN_MEMORY_KIB ||
    memory > MAX_MEMORY_KIB ||
    !Number.isInteger(passes) ||
    passes < MIN_PASSES ||
    passes > MAX_PASSES ||
    !Number.isInteger(parallelism) ||
    parallelism < MIN_PARALLELISM ||
    parallelism > MAX_PARALLELISM
  ) {
    return null;
  }

  const salt = fromUnpaddedBase64(saltPart);
  const hash = fromUnpaddedBase64(hashPart);
  if (
    !salt ||
    !hash ||
    salt.length < MIN_SALT_BYTES ||
    hash.length < MIN_TAG_BYTES ||
    hash.length > MAX_TAG_BYTES
  ) {
    return null;
  }

  return { memory, passes, parallelism, salt, hash };
}

/**
 * Hashes a plaintext password using Argon2id with a random 16-byte salt and
 * returns a self-describing PHC-formatted string.
 */
export async function hashPassword(plain: string): Promise<string> {
  if (typeof plain !== 'string' || plain.length === 0) {
    throw new Error('Password must not be empty');
  }
  if (plain.length > MAX_PASSWORD_LENGTH) {
    throw new Error(`Password must not exceed ${MAX_PASSWORD_LENGTH} characters`);
  }

  const salt = randomBytes(SALT_LENGTH_BYTES);
  const derivedKey = await deriveArgon2id(
    plain,
    salt,
    DEFAULT_MEMORY_KIB,
    DEFAULT_PASSES,
    DEFAULT_PARALLELISM,
    TAG_LENGTH_BYTES,
  );

  return `$argon2id$v=${ARGON2_VERSION}$m=${DEFAULT_MEMORY_KIB},t=${DEFAULT_PASSES},p=${DEFAULT_PARALLELISM}$${toUnpaddedBase64(salt)}$${toUnpaddedBase64(derivedKey)}`;
}

/**
 * Verifies a plaintext password against a stored Argon2id hash string using
 * constant-time comparison. Never throws on malformed, empty, or locked inputs.
 */
export async function verifyPassword(plain: string, stored: string): Promise<boolean> {
  try {
    if (typeof plain !== 'string' || plain.length === 0 || plain.length > MAX_PASSWORD_LENGTH) {
      return false;
    }

    const parsed = parseStoredHash(stored);
    if (!parsed) {
      return false;
    }

    const derivedKey = await deriveArgon2id(
      plain,
      parsed.salt,
      parsed.memory,
      parsed.passes,
      parsed.parallelism,
      parsed.hash.length,
    );

    if (derivedKey.length !== parsed.hash.length) {
      return false;
    }

    return timingSafeEqual(derivedKey, parsed.hash);
  } catch {
    return false;
  }
}
