import type { Fingerprint, SubmissionFingerprintProfile } from '@grader/shared';
import { filterSourceFiles, type FilterSourceFilesOptions, type SourceFile } from './files.js';
import { tokenizeSource, type SourceLanguage, type Token } from './tokenizer.js';

export const DEFAULT_KGRAM_SIZE = 5;
export const DEFAULT_WINDOW_SIZE = 4;

const FNV_OFFSET_BASIS_64 = 0xcbf29ce484222325n;
const FNV_PRIME_64 = 0x100000001b3n;
const MASK_64 = 0xffffffffffffffffn;

/**
 * Compute a deterministic 64-bit FNV-1a hex digest for a k-gram of tokens.
 */
export function hashKgram(tokens: readonly Token[], start: number, k: number): bigint {
  let hash = FNV_OFFSET_BASIS_64;
  for (let i = 0; i < k; i += 1) {
    const token = tokens[start + i].value;
    for (let j = 0; j < token.length; j += 1) {
      hash ^= BigInt(token.charCodeAt(j));
      hash = (hash * FNV_PRIME_64) & MASK_64;
    }
    // Delimiter byte between tokens prevents boundary collisions (e.g. ["ab","c"] vs ["a","bc"]).
    hash ^= 0x1fn;
    hash = (hash * FNV_PRIME_64) & MASK_64;
  }
  return hash;
}

function formatHash64(hash: bigint): string {
  return hash.toString(16).padStart(16, '0');
}

interface KgramEntry {
  hash: bigint;
  line: number;
}

/**
 * Apply Schleimer's Winnowing algorithm to select representative fingerprints
 * from a file's k-gram hash sequence.
 */
function winnowKgrams(
  kgrams: readonly KgramEntry[],
  filePath: string,
  windowSize: number,
): Fingerprint[] {
  if (kgrams.length === 0) {
    return [];
  }

  const selected: Fingerprint[] = [];

  if (kgrams.length <= windowSize) {
    let minIdx = 0;
    for (let i = 1; i < kgrams.length; i += 1) {
      if (kgrams[i].hash <= kgrams[minIdx].hash) {
        minIdx = i;
      }
    }
    selected.push({
      hash: formatHash64(kgrams[minIdx].hash),
      file: filePath,
      line: kgrams[minIdx].line,
    });
    return selected;
  }

  let minIdx = -1;
  for (let windowStart = 0; windowStart <= kgrams.length - windowSize; windowStart += 1) {
    const windowEnd = windowStart + windowSize - 1;
    let changed = false;

    if (minIdx < windowStart) {
      // Previous minimum fell out of window; scan from right to left to keep rightmost tie.
      minIdx = windowEnd;
      for (let i = windowEnd - 1; i >= windowStart; i -= 1) {
        if (kgrams[i].hash < kgrams[minIdx].hash) {
          minIdx = i;
        }
      }
      changed = true;
    } else if (kgrams[windowEnd].hash <= kgrams[minIdx].hash) {
      minIdx = windowEnd;
      changed = true;
    }

    if (changed) {
      selected.push({
        hash: formatHash64(kgrams[minIdx].hash),
        file: filePath,
        line: kgrams[minIdx].line,
      });
    }
  }

  return selected;
}

export interface GenerateFingerprintsOptions extends FilterSourceFilesOptions {
  k?: number;
  windowSize?: number;
}

/**
 * Generate a Winnowing fingerprint profile for a submission's source files.
 */
export function generateFingerprints(
  files: readonly SourceFile[],
  options?: GenerateFingerprintsOptions,
): SubmissionFingerprintProfile {
  const k = options?.k ?? DEFAULT_KGRAM_SIZE;
  const windowSize = options?.windowSize ?? DEFAULT_WINDOW_SIZE;

  if (!Number.isInteger(k) || k < 1) {
    throw new RangeError('k must be a positive integer');
  }
  if (!Number.isInteger(windowSize) || windowSize < 1) {
    throw new RangeError('windowSize must be a positive integer');
  }

  const filteredFiles = filterSourceFiles(files, options);
  const fingerprints: Fingerprint[] = [];
  let tokenCount = 0;

  for (const file of filteredFiles) {
    const language: SourceLanguage = file.path.toLowerCase().endsWith('.go') ? 'go' : 'js';
    const tokens = tokenizeSource(file.content, { language });
    tokenCount += tokens.length;

    if (tokens.length < k) {
      continue;
    }

    const kgrams: KgramEntry[] = [];
    for (let i = 0; i <= tokens.length - k; i += 1) {
      kgrams.push({
        hash: hashKgram(tokens, i, k),
        line: tokens[i].line,
      });
    }

    fingerprints.push(...winnowKgrams(kgrams, file.path, windowSize));
  }

  return {
    k,
    windowSize,
    fileCount: filteredFiles.length,
    tokenCount,
    fingerprints,
  };
}
