import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { resolve, sep } from 'node:path';
import { gunzipSync } from 'node:zlib';

export interface ArchiveLimits {
  maxCompressedBytes?: number;
  maxTotalBytes?: number;
  maxEntries?: number;
  maxDepth?: number;
}

export interface EffectiveArchiveLimits {
  maxCompressedBytes: number;
  maxTotalBytes: number;
  maxEntries: number;
  maxDepth: number;
}

export const DEFAULT_ARCHIVE_LIMITS: EffectiveArchiveLimits = {
  maxCompressedBytes: 25 * 1024 * 1024,
  maxTotalBytes: 100 * 1024 * 1024,
  maxEntries: 10_000,
  maxDepth: 20,
};

export interface ExtractTarGzOptions {
  limits?: ArchiveLimits;
  stripComponents?: number;
}

export interface ExtractResult {
  entryCount: number;
  totalBytes: number;
}

/**
 * Error thrown when a submission tarball is malformed, oversized, or contains unsafe entries.
 */
export class SubmissionArchiveError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SubmissionArchiveError';
  }
}

const TAR_BLOCK_SIZE = 512;
// Allow extra room for 512-byte tar headers when bounding gunzipSync output.
const MAX_HEADER_OVERHEAD_BYTES = 16 * 1024 * 1024;

function readNullTerminatedAscii(buf: Buffer, start: number, length: number): string {
  const slice = buf.subarray(start, start + length);
  const nulIdx = slice.indexOf(0);
  return (nulIdx >= 0 ? slice.subarray(0, nulIdx) : slice).toString('utf8');
}

function parseOctal(buf: Buffer, start: number, length: number): number {
  const raw = readNullTerminatedAscii(buf, start, length).trim();
  if (raw.length === 0) {
    return 0;
  }
  if (!/^[0-7]+$/.test(raw)) {
    throw new SubmissionArchiveError('Invalid octal field in tar header');
  }
  return Number.parseInt(raw, 8);
}

function verifyHeaderChecksum(block: Buffer): void {
  const expected = parseOctal(block, 148, 8);
  let actual = 0;
  for (let i = 0; i < TAR_BLOCK_SIZE; i += 1) {
    actual += i >= 148 && i < 156 ? 0x20 : block[i];
  }
  if (actual !== expected) {
    throw new SubmissionArchiveError('Invalid tar header checksum');
  }
}

function isZeroBlock(block: Buffer): boolean {
  for (let i = 0; i < block.length; i += 1) {
    if (block[i] !== 0) {
      return false;
    }
  }
  return true;
}

function normalizeAndValidatePath(
  rawPath: string,
  stripComponents: number,
  maxDepth: number,
): string[] | null {
  if (rawPath.length === 0 || rawPath.includes('\0') || rawPath.includes('\\')) {
    throw new SubmissionArchiveError('Unsafe characters in tar entry path');
  }
  if (rawPath.startsWith('/') || /^[A-Za-z]:/.test(rawPath)) {
    throw new SubmissionArchiveError('Absolute path rejected in tar archive');
  }

  const rawSegments = rawPath.split('/').filter((s) => s.length > 0);
  if (rawSegments.length === 0) {
    return null;
  }

  for (const seg of rawSegments) {
    if (seg === '.' || seg === '..') {
      throw new SubmissionArchiveError('Path traversal segment rejected in tar archive');
    }
  }

  const stripped = rawSegments.slice(stripComponents);
  if (stripped.length === 0) {
    return null;
  }

  if (stripped.length > maxDepth) {
    throw new SubmissionArchiveError(`Archive entry exceeds maxDepth (${maxDepth})`);
  }

  return stripped;
}

export function resolveArchiveLimits(limits?: ArchiveLimits): EffectiveArchiveLimits {
  return {
    maxCompressedBytes: limits?.maxCompressedBytes ?? DEFAULT_ARCHIVE_LIMITS.maxCompressedBytes,
    maxTotalBytes: limits?.maxTotalBytes ?? DEFAULT_ARCHIVE_LIMITS.maxTotalBytes,
    maxEntries: limits?.maxEntries ?? DEFAULT_ARCHIVE_LIMITS.maxEntries,
    maxDepth: limits?.maxDepth ?? DEFAULT_ARCHIVE_LIMITS.maxDepth,
  };
}

/**
 * Decompress and extract a .tar.gz buffer into `destDir` using an allowlist-only USTAR parser.
 * Rejects absolute paths, `..`, symlinks, hard links, devices, oversized archives, and excessive depth/entries.
 */
export function extractTarGzSafely(
  compressedArchive: Buffer,
  destDir: string,
  options?: ExtractTarGzOptions,
): ExtractResult {
  const limits = resolveArchiveLimits(options?.limits);
  const stripComponents = options?.stripComponents ?? 0;

  if (compressedArchive.length > limits.maxCompressedBytes) {
    throw new SubmissionArchiveError('Compressed archive exceeds maxCompressedBytes');
  }

  const maxDecompressedBytes =
    limits.maxTotalBytes + Math.min(limits.maxEntries * TAR_BLOCK_SIZE, MAX_HEADER_OVERHEAD_BYTES);

  let tarBuffer: Buffer;
  try {
    tarBuffer = gunzipSync(compressedArchive, { maxOutputLength: maxDecompressedBytes });
  } catch {
    throw new SubmissionArchiveError(
      'Failed to decompress submission archive or size limit exceeded',
    );
  }

  const realDestDir = realpathSync(destDir);
  const destPrefix = realDestDir.endsWith(sep) ? realDestDir : `${realDestDir}${sep}`;

  let offset = 0;
  let entryCount = 0;
  let totalBytes = 0;

  while (offset + TAR_BLOCK_SIZE <= tarBuffer.length) {
    const header = tarBuffer.subarray(offset, offset + TAR_BLOCK_SIZE);
    offset += TAR_BLOCK_SIZE;

    if (isZeroBlock(header)) {
      break;
    }

    verifyHeaderChecksum(header);

    const name = readNullTerminatedAscii(header, 0, 100);
    const prefix = readNullTerminatedAscii(header, 345, 155);
    const rawPath = prefix.length > 0 ? `${prefix}/${name}` : name;
    const size = parseOctal(header, 124, 12);
    const typeFlag = String.fromCharCode(header[156]);
    const paddedSize = Math.ceil(size / TAR_BLOCK_SIZE) * TAR_BLOCK_SIZE;

    if (offset + paddedSize > tarBuffer.length) {
      throw new SubmissionArchiveError('Truncated tar entry payload');
    }

    const payload = tarBuffer.subarray(offset, offset + size);
    offset += paddedSize;

    // Skip PAX extended/global metadata headers (e.g. GitHub's pax_global_header).
    if (typeFlag === 'g' || typeFlag === 'x') {
      continue;
    }

    // Strict allowlist: only regular files ('0' or '\0') and directories ('5').
    // Rejects hard links ('1'), symlinks ('2'), char/block devices ('3'/'4'), FIFOs ('6'), etc.
    const isRegularFile = typeFlag === '0' || typeFlag === '\0';
    const isDirectory = typeFlag === '5';
    if (!isRegularFile && !isDirectory) {
      throw new SubmissionArchiveError(`Unsupported tar entry type "${typeFlag}"`);
    }

    entryCount += 1;
    if (entryCount > limits.maxEntries) {
      throw new SubmissionArchiveError(`Archive exceeds maxEntries (${limits.maxEntries})`);
    }

    if (isRegularFile) {
      totalBytes += size;
      if (totalBytes > limits.maxTotalBytes) {
        throw new SubmissionArchiveError(`Archive exceeds maxTotalBytes (${limits.maxTotalBytes})`);
      }
    }

    const segments = normalizeAndValidatePath(rawPath, stripComponents, limits.maxDepth);
    if (!segments) {
      continue;
    }

    const targetPath = resolve(realDestDir, ...segments);
    if (!targetPath.startsWith(destPrefix)) {
      throw new SubmissionArchiveError('Resolved path escapes extraction root');
    }

    if (isDirectory) {
      mkdirSync(targetPath, { recursive: true, mode: 0o755 });
    } else {
      const parentDir = resolve(targetPath, '..');
      mkdirSync(parentDir, { recursive: true, mode: 0o755 });
      writeFileSync(targetPath, payload, { flag: 'wx', mode: 0o644 });
    }
  }

  return { entryCount, totalBytes };
}
