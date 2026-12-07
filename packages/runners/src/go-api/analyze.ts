import { lstat, readdir, readFile } from 'node:fs/promises';
import { extname, join, relative } from 'node:path';
import type { SandboxLimits, SandboxRunner } from '@grader/sandbox';
import type {
  QualityComplexityResult,
  QualityDocumentationResult,
  QualityHygieneResult,
  QualityLintResult,
  QualityResult,
  RunContext,
} from '../runner.js';

const MAX_INSPECTABLE_FILE_BYTES = 512 * 1024;
const MAX_LINT_FINDINGS = 50;
const COMPLEXITY_THRESHOLD = 10;
const DEFAULT_ANALYZE_LIMITS: SandboxLimits = {
  memoryMb: 512,
  cpus: 1,
  pids: 128,
  timeoutMs: 60_000,
  tmpfsMb: 256,
};

const BINARY_EXTENSIONS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.ico',
  '.pdf',
  '.zip',
  '.gz',
  '.tar',
  '.tgz',
  '.wasm',
  '.exe',
  '.bin',
  '.woff',
  '.woff2',
  '.ttf',
  '.eot',
  '.mp3',
  '.mp4',
]);

interface SecretPattern {
  label: string;
  regex: RegExp;
}

const SECRET_PATTERNS: readonly SecretPattern[] = [
  {
    label: 'aws_secret_access_key',
    regex: /\bAWS_SECRET_ACCESS_KEY\s*[:=]\s*['"]?[A-Za-z0-9/+=]{16,}['"]?/g,
  },
  {
    label: 'aws_access_key_id',
    regex: /\bAKIA[0-9A-Z]{16}\b/g,
  },
  {
    label: 'private_key',
    regex: /-----BEGIN (?:RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY-----/g,
  },
  {
    label: 'bearer_token',
    regex: /\bBearer\s+[A-Za-z0-9\-._~+/]{16,}=*/g,
  },
  {
    label: 'hardcoded_api_token',
    regex:
      /\b(?:api[_-]?key|api[_-]?secret|auth[_-]?token|access[_-]?token|secret[_-]?key)\s*[:=]\s*['"][A-Za-z0-9_\-./+=]{12,}['"]/gi,
  },
  {
    label: 'provider_token',
    regex: /\b(?:ghp_[A-Za-z0-9]{20,}|sk-[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{10,})\b/g,
  },
];

const GO_SETUP_INSTRUCTION_REGEX = /\b(go\s+run|go\s+test|go\s+build|install|start|run|test)\b/i;

export interface AnalyzeGoApiOptions {
  sandbox?: SandboxRunner;
  baseImage?: string;
  limits?: SandboxLimits;
}

interface WalkedGoWorkspace {
  goSourceFiles: string[];
  hygiene: QualityHygieneResult;
  readmePath: string | null;
}

function toPosixRelative(rootDir: string, targetPath: string): string {
  return relative(rootDir, targetPath).replace(/\\/g, '/');
}

function isExcludedEnvExample(fileName: string): boolean {
  const lower = fileName.toLowerCase();
  return lower === '.env.example' || lower === '.env.sample';
}

function countPatternMatches(content: string, regex: RegExp): number {
  const fresh = new RegExp(regex.source, regex.flags);
  let count = 0;
  while (fresh.exec(content) !== null) {
    count += 1;
  }
  return count;
}

async function scanFileForSecrets(
  filePath: string,
  relPath: string,
  findings: string[],
): Promise<number> {
  const ext = extname(filePath).toLowerCase();
  if (BINARY_EXTENSIONS.has(ext)) {
    return 0;
  }

  let fileStat;
  try {
    fileStat = await lstat(filePath);
  } catch {
    return 0;
  }

  if (!fileStat.isFile() || fileStat.size > MAX_INSPECTABLE_FILE_BYTES) {
    return 0;
  }

  let content: string;
  try {
    content = await readFile(filePath, 'utf8');
  } catch {
    return 0;
  }

  if (content.includes('\0')) {
    return 0;
  }

  let fileSecrets = 0;
  for (const pattern of SECRET_PATTERNS) {
    const matches = countPatternMatches(content, pattern.regex);
    if (matches > 0) {
      fileSecrets += matches;
      findings.push(
        `Potential secret (${pattern.label}) detected in ${relPath} (${matches} match${matches === 1 ? '' : 'es'})`,
      );
    }
  }

  return fileSecrets;
}

async function walkGoWorkspace(workspaceDir: string): Promise<WalkedGoWorkspace> {
  const goSourceFiles: string[] = [];
  const hygieneFindings: string[] = [];
  let hasEnvFile = false;
  let potentialSecretsCount = 0;
  let readmePath: string | null = null;

  async function visit(currentDir: string, isRoot: boolean): Promise<void> {
    const entries = await readdir(currentDir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      if (entry.isSymbolicLink()) {
        continue;
      }

      if (entry.name === '.git') {
        continue;
      }

      const fullPath = join(currentDir, entry.name);
      const relPath = toPosixRelative(workspaceDir, fullPath);

      if (entry.isDirectory()) {
        if (entry.name === 'vendor') {
          hygieneFindings.push(`Committed vendor directory detected at ${relPath}`);
          continue;
        }
        await visit(fullPath, false);
        continue;
      }

      if (!entry.isFile()) {
        continue;
      }

      if (isRoot && /^readme\.md$/i.test(entry.name)) {
        readmePath = fullPath;
      }

      if (entry.name.startsWith('.env') && !isExcludedEnvExample(entry.name)) {
        hasEnvFile = true;
        hygieneFindings.push(`Committed environment file detected: ${relPath}`);
      }

      potentialSecretsCount += await scanFileForSecrets(fullPath, relPath, hygieneFindings);

      const lowerName = entry.name.toLowerCase();
      if (lowerName.endsWith('.go') && !lowerName.endsWith('_test.go')) {
        try {
          const stat = await lstat(fullPath);
          if (stat.isFile() && stat.size <= MAX_INSPECTABLE_FILE_BYTES) {
            goSourceFiles.push(fullPath);
          }
        } catch {
          // Ignore unreadable files.
        }
      }
    }
  }

  await visit(workspaceDir, true);

  return {
    goSourceFiles,
    hygiene: {
      hasNodeModules: false,
      hasEnvFile,
      potentialSecretsCount,
      findings: hygieneFindings.sort((a, b) => a.localeCompare(b)),
    },
    readmePath,
  };
}

async function analyzeGoDocumentation(
  readmePath: string | null,
): Promise<QualityDocumentationResult> {
  if (readmePath === null) {
    return {
      hasReadme: false,
      hasSetupInstructions: false,
      findings: ['Missing README.md at repository root'],
    };
  }

  let content = '';
  try {
    const stat = await lstat(readmePath);
    if (stat.isFile() && stat.size <= MAX_INSPECTABLE_FILE_BYTES) {
      content = await readFile(readmePath, 'utf8');
    }
  } catch {
    return {
      hasReadme: true,
      hasSetupInstructions: false,
      findings: ['README.md could not be read'],
    };
  }

  const hasSetupInstructions = GO_SETUP_INSTRUCTION_REGEX.test(content);
  if (!hasSetupInstructions) {
    return {
      hasReadme: true,
      hasSetupInstructions: false,
      findings: ['README.md is missing Go setup or run instructions'],
    };
  }

  return {
    hasReadme: true,
    hasSetupInstructions: true,
    findings: [],
  };
}

/**
 * Strip Go comments and string/rune literals while preserving newlines so
 * brace and keyword scanning is not fooled by literals or comments.
 */
function stripGoCommentsAndLiterals(source: string): string {
  const out: string[] = [];
  const len = source.length;
  let i = 0;

  while (i < len) {
    const ch = source[i];

    // Single-line comment
    if (ch === '/' && i + 1 < len && source[i + 1] === '/') {
      i += 2;
      while (i < len && source[i] !== '\n') {
        i += 1;
      }
      continue;
    }

    // Multi-line comment
    if (ch === '/' && i + 1 < len && source[i + 1] === '*') {
      i += 2;
      while (i < len) {
        if (source[i] === '\n') {
          out.push('\n');
        } else if (source[i] === '*' && i + 1 < len && source[i + 1] === '/') {
          i += 2;
          break;
        }
        i += 1;
      }
      out.push(' ');
      continue;
    }

    // Raw string literal (no backslash escapes in Go)
    if (ch === '`') {
      i += 1;
      while (i < len) {
        if (source[i] === '\n') {
          out.push('\n');
        } else if (source[i] === '`') {
          i += 1;
          break;
        }
        i += 1;
      }
      out.push(' ');
      continue;
    }

    // Interpreted string or rune literal
    if (ch === '"' || ch === "'") {
      const quote = ch;
      i += 1;
      while (i < len) {
        if (source[i] === '\\') {
          i += 2;
          continue;
        }
        if (source[i] === '\n') {
          out.push('\n');
          i += 1;
          break;
        }
        if (source[i] === quote) {
          i += 1;
          break;
        }
        i += 1;
      }
      out.push(' ');
      continue;
    }

    out.push(ch);
    i += 1;
  }

  return out.join('');
}

function isIdentChar(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    (code >= 48 && code <= 57) ||
    code === 95
  );
}

function skipBalanced(text: string, start: number, open: string, close: string): number {
  let depth = 0;
  let i = start;
  while (i < text.length) {
    if (text[i] === open) {
      depth += 1;
    } else if (text[i] === close) {
      depth -= 1;
      if (depth === 0) {
        return i + 1;
      }
    }
    i += 1;
  }
  return text.length;
}

function skipSpacesAndTabs(text: string, start: number): number {
  let i = start;
  while (i < text.length && (text[i] === ' ' || text[i] === '\t' || text[i] === '\r')) {
    i += 1;
  }
  return i;
}

function countBodyBranches(body: string): number {
  let branches = 0;
  const keywordRegex = /\b(?:if|for|case)\b|&&|\|\|/g;
  while (keywordRegex.exec(body) !== null) {
    branches += 1;
  }
  return branches;
}

/**
 * Measure per-function cyclomatic complexity in a Go source file.
 * Base complexity is 1 per function; each `if`, `for`, `case`, `&&`, and `||` adds 1.
 */
export function measureGoCyclomaticComplexity(source: string): {
  maxComplexity: number;
  functionCount: number;
  totalComplexity: number;
} {
  const clean = stripGoCommentsAndLiterals(source);
  const len = clean.length;
  let i = 0;
  let braceDepth = 0;
  let maxComplexity = 0;
  let functionCount = 0;
  let totalComplexity = 0;

  while (i < len) {
    const ch = clean[i];

    if (ch === '{') {
      braceDepth += 1;
      i += 1;
      continue;
    }
    if (ch === '}') {
      if (braceDepth > 0) {
        braceDepth -= 1;
      }
      i += 1;
      continue;
    }

    if (
      braceDepth === 0 &&
      clean.startsWith('func', i) &&
      (i === 0 || !isIdentChar(clean[i - 1])) &&
      (i + 4 >= len || !isIdentChar(clean[i + 4]))
    ) {
      let cursor = skipSpacesAndTabs(clean, i + 4);

      // Optional method receiver: (r *Repo)
      if (clean[cursor] === '(') {
        cursor = skipBalanced(clean, cursor, '(', ')');
        cursor = skipSpacesAndTabs(clean, cursor);
      }

      // Function name
      while (cursor < len && isIdentChar(clean[cursor])) {
        cursor += 1;
      }
      cursor = skipSpacesAndTabs(clean, cursor);

      // Optional type parameters: [T any]
      if (clean[cursor] === '[') {
        cursor = skipBalanced(clean, cursor, '[', ']');
        cursor = skipSpacesAndTabs(clean, cursor);
      }

      // Parameter list: (...)
      if (clean[cursor] === '(') {
        cursor = skipBalanced(clean, cursor, '(', ')');
      }

      // Advance to opening `{` of function body on the same signature line
      let parenDepth = 0;
      let bodyStart = -1;
      while (cursor < len) {
        const c = clean[cursor];
        if (c === '(') {
          parenDepth += 1;
        } else if (c === ')') {
          if (parenDepth > 0) parenDepth -= 1;
        } else if (c === '{' && parenDepth === 0) {
          bodyStart = cursor;
          break;
        } else if ((c === '\n' || c === ';') && parenDepth === 0) {
          break;
        }
        cursor += 1;
      }

      if (bodyStart !== -1) {
        const bodyEnd = skipBalanced(clean, bodyStart, '{', '}');
        const body = clean.slice(bodyStart + 1, Math.max(bodyStart + 1, bodyEnd - 1));
        const complexity = 1 + countBodyBranches(body);
        functionCount += 1;
        totalComplexity += complexity;
        if (complexity > maxComplexity) {
          maxComplexity = complexity;
        }
        i = bodyEnd;
        continue;
      }
    }

    i += 1;
  }

  return { maxComplexity, functionCount, totalComplexity };
}

/**
 * Parse `gofmt -l .` output lines into warning count and formatted findings.
 */
export function parseGofmtOutput(stdout: string): { warningCount: number; findings: string[] } {
  const findings: string[] = [];
  let warningCount = 0;

  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0) {
      continue;
    }
    const normalized = line.replace(/^\.\//, '').replace(/\\/g, '/');
    if (normalized === 'vendor' || normalized.startsWith('vendor/')) {
      continue;
    }
    warningCount += 1;
    if (findings.length < MAX_LINT_FINDINGS) {
      findings.push(`gofmt: ${normalized} is not formatted`);
    }
  }

  return { warningCount, findings };
}

/**
 * Parse `go vet ./...` output into error count and findings.
 */
export function parseGoVetOutput(
  stdout: string,
  stderr: string,
): { errorCount: number; findings: string[] } {
  const findings: string[] = [];
  let errorCount = 0;
  const combined = [stderr, stdout].filter((s) => s.length > 0).join('\n');

  for (const rawLine of combined.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith('#')) {
      continue;
    }
    if (line.startsWith('vendor/') || line.startsWith('./vendor/')) {
      continue;
    }
    errorCount += 1;
    if (findings.length < MAX_LINT_FINDINGS) {
      findings.push(`go vet: ${line}`);
    }
  }

  return { errorCount, findings };
}

async function analyzeComplexity(
  workspaceDir: string,
  goSourceFiles: readonly string[],
): Promise<QualityComplexityResult> {
  let maxComplexity = 0;
  let totalComplexity = 0;
  let totalFunctions = 0;
  const highComplexityFiles: string[] = [];

  for (const filePath of goSourceFiles) {
    let content: string;
    try {
      content = await readFile(filePath, 'utf8');
    } catch {
      continue;
    }

    const stats = measureGoCyclomaticComplexity(content);
    totalFunctions += stats.functionCount;
    totalComplexity += stats.totalComplexity;
    if (stats.maxComplexity > maxComplexity) {
      maxComplexity = stats.maxComplexity;
    }
    if (stats.maxComplexity > COMPLEXITY_THRESHOLD) {
      highComplexityFiles.push(toPosixRelative(workspaceDir, filePath));
    }
  }

  const averageComplexity =
    totalFunctions === 0 ? 0 : Math.round((totalComplexity / totalFunctions) * 100) / 100;

  return {
    maxComplexity,
    averageComplexity,
    highComplexityFiles: highComplexityFiles.sort((a, b) => a.localeCompare(b)),
  };
}

async function analyzeLintInSandbox(
  ctx: RunContext,
  options: AnalyzeGoApiOptions,
): Promise<QualityLintResult> {
  if (!options.sandbox) {
    return {
      errorCount: 0,
      warningCount: 0,
      findings: [],
    };
  }

  const image = options.baseImage ?? 'golang:1.23-alpine';
  const limits = options.limits ?? DEFAULT_ANALYZE_LIMITS;
  const goEnv = {
    CGO_ENABLED: '0',
    GOPROXY: 'off',
    GOMODCACHE: '/tmp/gomodcache',
    GOCACHE: '/tmp/gocache',
    HOME: '/tmp',
  };

  let errorCount = 0;
  let warningCount = 0;
  const findings: string[] = [];

  try {
    const fmtResult = await options.sandbox.run({
      image,
      command: ['gofmt', '-l', '.'],
      workspaceDir: ctx.workspaceDir,
      networkMode: { kind: 'none' },
      env: goEnv,
      limits,
      signal: ctx.signal,
    });
    const parsedFmt = parseGofmtOutput(fmtResult.stdout);
    warningCount += parsedFmt.warningCount;
    findings.push(...parsedFmt.findings);
  } catch {
    findings.push('gofmt check failed to execute');
  }

  try {
    const vetResult = await options.sandbox.run({
      image,
      command: ['go', 'vet', './...'],
      workspaceDir: ctx.workspaceDir,
      networkMode: { kind: 'none' },
      env: goEnv,
      limits,
      signal: ctx.signal,
    });
    const parsedVet = parseGoVetOutput(vetResult.stdout, vetResult.stderr);
    errorCount += parsedVet.errorCount;
    for (const item of parsedVet.findings) {
      if (findings.length >= MAX_LINT_FINDINGS) {
        break;
      }
      findings.push(item);
    }
  } catch {
    findings.push('go vet check failed to execute');
  }

  return {
    errorCount,
    warningCount,
    findings,
  };
}

/**
 * Run static quality, complexity, hygiene, and documentation analysis on a Go submission workspace.
 */
export async function analyzeGoApiWorkspace(
  ctx: RunContext,
  options: AnalyzeGoApiOptions = {},
): Promise<QualityResult> {
  if (ctx.signal?.aborted) {
    throw new Error('Analysis aborted');
  }

  const walked = await walkGoWorkspace(ctx.workspaceDir);
  const [documentation, complexity, lint] = await Promise.all([
    analyzeGoDocumentation(walked.readmePath),
    analyzeComplexity(ctx.workspaceDir, walked.goSourceFiles),
    analyzeLintInSandbox(ctx, options),
  ]);

  ctx.logger?.info(
    {
      runner: 'go-api',
      phase: 'analyze',
      sourceFilesCount: walked.goSourceFiles.length,
      lintErrors: lint.errorCount,
      lintWarnings: lint.warningCount,
      highComplexityFiles: complexity.highComplexityFiles.length,
      hasEnvFile: walked.hygiene.hasEnvFile,
      potentialSecretsCount: walked.hygiene.potentialSecretsCount,
      hasReadme: documentation.hasReadme,
      hasSetupInstructions: documentation.hasSetupInstructions,
    },
    'Go API static quality analysis completed',
  );

  return {
    lint,
    complexity,
    hygiene: walked.hygiene,
    documentation,
  };
}
