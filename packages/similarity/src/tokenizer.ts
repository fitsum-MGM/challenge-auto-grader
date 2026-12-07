export interface Token {
  value: string;
  line: number;
}

export type SourceLanguage = 'js' | 'ts' | 'go';

export interface TokenizeOptions {
  language?: SourceLanguage;
}

const JS_TS_KEYWORDS = new Set([
  'abstract',
  'any',
  'as',
  'async',
  'await',
  'boolean',
  'break',
  'case',
  'catch',
  'class',
  'const',
  'continue',
  'debugger',
  'declare',
  'default',
  'delete',
  'do',
  'else',
  'enum',
  'export',
  'extends',
  'false',
  'finally',
  'for',
  'from',
  'function',
  'get',
  'if',
  'implements',
  'import',
  'in',
  'infer',
  'instanceof',
  'interface',
  'is',
  'keyof',
  'let',
  'module',
  'namespace',
  'never',
  'new',
  'null',
  'number',
  'object',
  'of',
  'override',
  'package',
  'private',
  'protected',
  'public',
  'readonly',
  'require',
  'return',
  'satisfies',
  'set',
  'static',
  'string',
  'super',
  'switch',
  'symbol',
  'this',
  'throw',
  'true',
  'try',
  'type',
  'typeof',
  'undefined',
  'unknown',
  'var',
  'void',
  'while',
  'with',
  'yield',
]);

const GO_KEYWORDS = new Set([
  'any',
  'bool',
  'break',
  'byte',
  'case',
  'chan',
  'comparable',
  'complex64',
  'complex128',
  'const',
  'continue',
  'default',
  'defer',
  'else',
  'error',
  'fallthrough',
  'false',
  'float32',
  'float64',
  'for',
  'func',
  'go',
  'goto',
  'if',
  'import',
  'int',
  'int8',
  'int16',
  'int32',
  'int64',
  'interface',
  'iota',
  'map',
  'nil',
  'package',
  'range',
  'return',
  'rune',
  'select',
  'string',
  'struct',
  'switch',
  'true',
  'type',
  'uint',
  'uint8',
  'uint16',
  'uint32',
  'uint64',
  'uintptr',
  'var',
]);

const ALL_KEYWORDS = new Set([...JS_TS_KEYWORDS, ...GO_KEYWORDS]);

const MULTI_CHAR_OPERATORS = [
  '===',
  '!==',
  '>>>',
  '>>=',
  '<<=',
  '**=',
  '??=',
  '&&=',
  '||=',
  '&^=',
  '...',
  ':=',
  '<-',
  '&^',
  '==',
  '!=',
  '<=',
  '>=',
  '=>',
  '&&',
  '||',
  '??',
  '?.',
  '++',
  '--',
  '+=',
  '-=',
  '*=',
  '/=',
  '%=',
  '**',
  '<<',
  '>>',
];

function isIdentifierStart(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (
    (code >= 65 && code <= 90) || // A-Z
    (code >= 97 && code <= 122) || // a-z
    code === 95 || // _
    code === 36 // $
  );
}

function isIdentifierPart(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return isIdentifierStart(ch) || (code >= 48 && code <= 57);
}

function isDigit(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return code >= 48 && code <= 57;
}

function isWhitespace(ch: string): boolean {
  return ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n' || ch === '\f' || ch === '\v';
}

function resolveKeywordSet(language?: SourceLanguage): ReadonlySet<string> {
  if (language === 'go') {
    return GO_KEYWORDS;
  }
  if (language === 'js' || language === 'ts') {
    return JS_TS_KEYWORDS;
  }
  return ALL_KEYWORDS;
}

/**
 * Lexically normalize JS/TS/Go source code into a token stream with 1-based line numbers:
 * - Strips single-line and multi-line comments
 * - Collapses whitespace
 * - Normalizes string/template/raw-string literals to `$STR`, numeric literals to `$NUM`,
 *   and non-keyword identifiers to `$ID`
 * - Preserves language keywords, operators, and punctuation
 */
export function tokenizeSource(source: string, options?: TokenizeOptions): Token[] {
  const keywords = resolveKeywordSet(options?.language);
  const isGoRawString = options?.language === 'go';
  const tokens: Token[] = [];
  let i = 0;
  let line = 1;
  const len = source.length;

  while (i < len) {
    const ch = source[i];

    if (isWhitespace(ch)) {
      if (ch === '\n') {
        line += 1;
      }
      i += 1;
      continue;
    }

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
          line += 1;
        } else if (source[i] === '*' && i + 1 < len && source[i + 1] === '/') {
          i += 2;
          break;
        }
        i += 1;
      }
      continue;
    }

    // Single or double-quoted string literal
    if (ch === "'" || ch === '"') {
      const quote = ch;
      const startLine = line;
      i += 1;
      while (i < len) {
        const cur = source[i];
        if (cur === '\\') {
          if (i + 1 < len && source[i + 1] === '\n') {
            line += 1;
          }
          i += 2;
          continue;
        }
        if (cur === '\n') {
          line += 1;
        }
        if (cur === quote) {
          i += 1;
          break;
        }
        i += 1;
      }
      tokens.push({ value: '$STR', line: startLine });
      continue;
    }

    // Template literal (JS/TS) or raw string literal (Go)
    if (ch === '`') {
      const startLine = line;
      i += 1;
      while (i < len) {
        const cur = source[i];
        if (!isGoRawString && cur === '\\') {
          if (i + 1 < len && source[i + 1] === '\n') {
            line += 1;
          }
          i += 2;
          continue;
        }
        if (cur === '\n') {
          line += 1;
        }
        if (cur === '`') {
          i += 1;
          break;
        }
        i += 1;
      }
      tokens.push({ value: '$STR', line: startLine });
      continue;
    }

    // Numeric literal
    if (isDigit(ch) || (ch === '.' && i + 1 < len && isDigit(source[i + 1]))) {
      const startLine = line;
      while (i < len) {
        const cur = source[i];
        if (
          isDigit(cur) ||
          cur === '.' ||
          cur === '_' ||
          cur === 'x' ||
          cur === 'X' ||
          cur === 'b' ||
          cur === 'B' ||
          cur === 'o' ||
          cur === 'O' ||
          cur === 'n' ||
          (cur >= 'a' && cur <= 'f') ||
          (cur >= 'A' && cur <= 'F')
        ) {
          if (
            (cur === 'e' || cur === 'E') &&
            i + 1 < len &&
            (source[i + 1] === '+' || source[i + 1] === '-')
          ) {
            i += 2;
            continue;
          }
          i += 1;
        } else {
          break;
        }
      }
      tokens.push({ value: '$NUM', line: startLine });
      continue;
    }

    // Identifier or keyword
    if (isIdentifierStart(ch)) {
      const startLine = line;
      const start = i;
      i += 1;
      while (i < len && isIdentifierPart(source[i])) {
        i += 1;
      }
      const ident = source.slice(start, i);
      const value = keywords.has(ident) ? ident : '$ID';
      tokens.push({ value, line: startLine });
      continue;
    }

    // Multi-character operators
    let matchedOp: string | null = null;
    for (const op of MULTI_CHAR_OPERATORS) {
      if (source.startsWith(op, i)) {
        matchedOp = op;
        break;
      }
    }
    if (matchedOp !== null) {
      tokens.push({ value: matchedOp, line });
      i += matchedOp.length;
      continue;
    }

    // Single-character punctuation/operator
    tokens.push({ value: ch, line });
    i += 1;
  }

  return tokens;
}

/**
 * Return a space-separated normalized token string for the given JS/TS/Go source.
 */
export function normalizeSource(source: string, options?: TokenizeOptions): string {
  return tokenizeSource(source, options)
    .map((t) => t.value)
    .join(' ');
}
