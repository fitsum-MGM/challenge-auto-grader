import { createHash } from 'node:crypto';

export interface SourceFile {
  path: string;
  content: string;
}

const SUPPORTED_EXTENSIONS = new Set([
  '.js',
  '.mjs',
  '.cjs',
  '.ts',
  '.mts',
  '.cts',
  '.jsx',
  '.tsx',
  '.go',
]);

const IGNORED_DIRECTORIES = new Set([
  'node_modules',
  'vendor',
  'dist',
  'build',
  'coverage',
  '.git',
  '.next',
  'out',
  '__tests__',
  'test',
  'tests',
  'testdata',
]);

const IGNORED_FILENAMES = new Set([
  'package-lock.json',
  'yarn.lock',
  'pnpm-lock.yaml',
  'npm-shrinkwrap.json',
  'go.mod',
  'go.sum',
]);

function normalizePath(rawPath: string): string {
  return rawPath.replace(/\\/g, '/').replace(/^\.\//, '');
}

function getExtension(normalizedPath: string): string {
  const base = normalizedPath.split('/').pop() ?? '';
  const dotIdx = base.lastIndexOf('.');
  if (dotIdx <= 0) {
    return '';
  }
  return base.slice(dotIdx).toLowerCase();
}

/**
 * Return true if the path is a supported JS/TS source file and not a test,
 * lockfile, declaration file, or build/dependency artifact.
 */
export function isSupportedSourcePath(rawPath: string): boolean {
  const normalized = normalizePath(rawPath);
  if (normalized.length === 0) {
    return false;
  }

  const segments = normalized.split('/');
  const filename = segments[segments.length - 1] ?? '';

  if (IGNORED_FILENAMES.has(filename.toLowerCase())) {
    return false;
  }

  for (let i = 0; i < segments.length - 1; i += 1) {
    if (IGNORED_DIRECTORIES.has(segments[i].toLowerCase())) {
      return false;
    }
  }

  const lowerName = filename.toLowerCase();
  if (
    lowerName.endsWith('.d.ts') ||
    lowerName.endsWith('_test.go') ||
    lowerName.includes('.test.') ||
    lowerName.includes('.spec.')
  ) {
    return false;
  }

  return SUPPORTED_EXTENSIONS.has(getExtension(normalized));
}

/**
 * Compute a deterministic SHA-256 hex digest for a file's contents (for template exclusion).
 */
export function computeFileHash(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

export interface FilterSourceFilesOptions {
  templateHashes?: ReadonlySet<string>;
  templatePaths?: ReadonlySet<string>;
}

/**
 * Filter candidate source files to supported non-boilerplate JS/TS files.
 */
export function filterSourceFiles(
  files: readonly SourceFile[],
  options?: FilterSourceFilesOptions,
): SourceFile[] {
  const templateHashes = options?.templateHashes;
  const templatePaths = options?.templatePaths;

  const filtered: SourceFile[] = [];
  for (const file of files) {
    if (!isSupportedSourcePath(file.path)) {
      continue;
    }
    const normalizedPath = normalizePath(file.path);
    if (templatePaths?.has(normalizedPath)) {
      continue;
    }
    if (templateHashes && templateHashes.has(computeFileHash(file.content))) {
      continue;
    }
    filtered.push({ path: normalizedPath, content: file.content });
  }
  return filtered;
}
