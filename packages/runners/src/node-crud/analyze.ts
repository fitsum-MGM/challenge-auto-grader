import { lstat, readdir, readFile } from 'node:fs/promises';
import { extname, join, relative } from 'node:path';
import type {
  QualityComplexityResult,
  QualityDocumentationResult,
  QualityHygieneResult,
  QualityLintResult,
  QualityResult,
} from '@grader/shared';
import { ESLint, type Linter } from 'eslint';
import tseslint from 'typescript-eslint';
import type { RunContext } from '../runner.js';

const MAX_INSPECTABLE_FILE_BYTES = 512 * 1024;
const MAX_LINT_FINDINGS = 50;
const COMPLEXITY_THRESHOLD = 10;

const JS_EXTENSIONS = new Set(['.js', '.mjs', '.cjs']);
const TS_EXTENSIONS = new Set(['.ts', '.mts', '.cts']);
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

const NODE_GLOBALS: Readonly<Record<string, 'readonly'>> = {
  AbortController: 'readonly',
  AbortSignal: 'readonly',
  Buffer: 'readonly',
  URL: 'readonly',
  URLSearchParams: 'readonly',
  __dirname: 'readonly',
  __filename: 'readonly',
  clearInterval: 'readonly',
  clearTimeout: 'readonly',
  console: 'readonly',
  exports: 'readonly',
  fetch: 'readonly',
  global: 'readonly',
  module: 'readonly',
  process: 'readonly',
  require: 'readonly',
  setInterval: 'readonly',
  setTimeout: 'readonly',
};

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

const SETUP_INSTRUCTION_REGEX = /\b(install|start|run|test)\b/i;
const COMPLEXITY_MESSAGE_REGEX = /complexity of (\d+)/i;

interface WalkedWorkspace {
  sourceFiles: string[];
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

  // Skip binary-like content containing null bytes.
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

async function walkWorkspace(workspaceDir: string): Promise<WalkedWorkspace> {
  const sourceFiles: string[] = [];
  const hygieneFindings: string[] = [];
  let hasNodeModules = false;
  let hasEnvFile = false;
  let potentialSecretsCount = 0;
  let readmePath: string | null = null;

  async function visit(currentDir: string, isRoot: boolean): Promise<void> {
    const entries = await readdir(currentDir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      // Never follow symlinks from untrusted candidate submissions.
      if (entry.isSymbolicLink()) {
        continue;
      }

      if (entry.name === '.git') {
        continue;
      }

      const fullPath = join(currentDir, entry.name);
      const relPath = toPosixRelative(workspaceDir, fullPath);

      if (entry.isDirectory()) {
        if (entry.name === 'node_modules') {
          hasNodeModules = true;
          hygieneFindings.push(`Committed node_modules directory detected at ${relPath}`);
          // Do not traverse into committed node_modules.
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

      const ext = extname(entry.name).toLowerCase();
      if (JS_EXTENSIONS.has(ext) || TS_EXTENSIONS.has(ext)) {
        try {
          const stat = await lstat(fullPath);
          if (stat.isFile() && stat.size <= MAX_INSPECTABLE_FILE_BYTES) {
            sourceFiles.push(fullPath);
          }
        } catch {
          // Ignore unreadable files.
        }
      }
    }
  }

  await visit(workspaceDir, true);

  return {
    sourceFiles,
    hygiene: {
      hasNodeModules,
      hasEnvFile,
      potentialSecretsCount,
      findings: hygieneFindings.sort((a, b) => a.localeCompare(b)),
    },
    readmePath,
  };
}

async function analyzeDocumentation(readmePath: string | null): Promise<QualityDocumentationResult> {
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

  const hasSetupInstructions = SETUP_INSTRUCTION_REGEX.test(content);
  if (!hasSetupInstructions) {
    return {
      hasReadme: true,
      hasSetupInstructions: false,
      findings: ['README.md is missing setup or run instructions'],
    };
  }

  return {
    hasReadme: true,
    hasSetupInstructions: true,
    findings: [],
  };
}

function buildControlledEslintConfig(): Linter.Config[] {
  const sharedRules: Linter.RulesRecord = {
    'no-eval': 'error',
    'no-implied-eval': 'error',
    'no-var': 'warn',
    'prefer-const': 'warn',
    eqeqeq: 'warn',
    complexity: ['warn', COMPLEXITY_THRESHOLD],
  };

  return [
    {
      files: ['**/*.js', '**/*.mjs'],
      languageOptions: {
        ecmaVersion: 'latest',
        sourceType: 'module',
        globals: NODE_GLOBALS,
      },
      rules: {
        ...sharedRules,
        'no-undef': 'error',
        'no-unused-vars': 'warn',
      },
    },
    {
      files: ['**/*.cjs'],
      languageOptions: {
        ecmaVersion: 'latest',
        sourceType: 'commonjs',
        globals: NODE_GLOBALS,
      },
      rules: {
        ...sharedRules,
        'no-undef': 'error',
        'no-unused-vars': 'warn',
      },
    },
    {
      files: ['**/*.ts', '**/*.mts', '**/*.cts'],
      languageOptions: {
        parser: tseslint.parser,
        ecmaVersion: 'latest',
        sourceType: 'module',
        globals: NODE_GLOBALS,
      },
      plugins: {
        '@typescript-eslint': tseslint.plugin as unknown as ESLint.Plugin,
      },
      rules: {
        ...sharedRules,
        '@typescript-eslint/no-unused-vars': 'warn',
      },
    },
  ];
}

async function analyzeLintAndComplexity(
  workspaceDir: string,
  sourceFiles: readonly string[],
): Promise<{ lint: QualityLintResult; complexity: QualityComplexityResult }> {
  if (sourceFiles.length === 0) {
    return {
      lint: {
        errorCount: 0,
        warningCount: 0,
        findings: [],
      },
      complexity: {
        maxComplexity: 0,
        averageComplexity: 0,
        highComplexityFiles: [],
      },
    };
  }

  // Security: overrideConfigFile: true prevents ESLint from loading candidate configs or plugins.
  const eslint = new ESLint({
    cwd: workspaceDir,
    overrideConfigFile: true,
    ignore: false,
    overrideConfig: buildControlledEslintConfig(),
  });

  const results = await eslint.lintFiles([...sourceFiles]);

  let errorCount = 0;
  let warningCount = 0;
  const lintFindings: string[] = [];
  const complexityValues: number[] = [];
  let maxComplexity = 0;
  const highComplexityFilesSet = new Set<string>();

  for (const result of results) {
    const relPath = toPosixRelative(workspaceDir, result.filePath);
    errorCount += result.errorCount;
    warningCount += result.warningCount;

    for (const msg of result.messages) {
      if (msg.ruleId === 'complexity') {
        highComplexityFilesSet.add(relPath);
        const match = COMPLEXITY_MESSAGE_REGEX.exec(msg.message);
        if (match?.[1] !== undefined) {
          const complexityVal = Number.parseInt(match[1], 10);
          if (Number.isFinite(complexityVal)) {
            complexityValues.push(complexityVal);
            if (complexityVal > maxComplexity) {
              maxComplexity = complexityVal;
            }
          }
        }
      }

      if (lintFindings.length < MAX_LINT_FINDINGS) {
        const line = msg.line ?? 0;
        const rule = msg.ruleId ?? 'syntax';
        lintFindings.push(`${relPath}:${line} (${rule}): ${msg.message}`);
      }
    }
  }

  const averageComplexity =
    complexityValues.length === 0
      ? 0
      : Math.round(
          (complexityValues.reduce((sum, val) => sum + val, 0) / complexityValues.length) * 100,
        ) / 100;

  return {
    lint: {
      errorCount,
      warningCount,
      findings: lintFindings,
    },
    complexity: {
      maxComplexity,
      averageComplexity,
      highComplexityFiles: [...highComplexityFilesSet].sort((a, b) => a.localeCompare(b)),
    },
  };
}

/**
 * Run static quality, complexity, hygiene, and documentation analysis on a submission workspace.
 */
export async function analyzeNodeCrudWorkspace(ctx: RunContext): Promise<QualityResult> {
  if (ctx.signal?.aborted) {
    throw new Error('Analysis aborted');
  }

  const walked = await walkWorkspace(ctx.workspaceDir);
  const [documentation, lintAndComplexity] = await Promise.all([
    analyzeDocumentation(walked.readmePath),
    analyzeLintAndComplexity(ctx.workspaceDir, walked.sourceFiles),
  ]);

  ctx.logger?.info(
    {
      runner: 'node-crud',
      phase: 'analyze',
      sourceFilesCount: walked.sourceFiles.length,
      lintErrors: lintAndComplexity.lint.errorCount,
      lintWarnings: lintAndComplexity.lint.warningCount,
      highComplexityFiles: lintAndComplexity.complexity.highComplexityFiles.length,
      hasNodeModules: walked.hygiene.hasNodeModules,
      hasEnvFile: walked.hygiene.hasEnvFile,
      potentialSecretsCount: walked.hygiene.potentialSecretsCount,
      hasReadme: documentation.hasReadme,
      hasSetupInstructions: documentation.hasSetupInstructions,
    },
    'Node CRUD static quality analysis completed',
  );

  return {
    lint: lintAndComplexity.lint,
    complexity: lintAndComplexity.complexity,
    hygiene: walked.hygiene,
    documentation,
  };
}
