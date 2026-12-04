// @ts-check
import js from '@eslint/js';
import tseslint from 'typescript-eslint';
import prettier from 'eslint-config-prettier';
import { resolve } from 'node:path';

// Minimal Node.js globals needed in this config file itself.
// We declare them inline to avoid a `globals` package dependency.
const nodeGlobals = /** @type {Record<string, 'readonly'>} */ ({
  process: 'readonly',
  URL: 'readonly',
});

export default tseslint.config(
  // ── Global ignores ────────────────────────────────────────────────────────
  {
    // Challenge fixtures are deliberately odd or hostile
    ignores: [
      '**/dist/**',
      '**/node_modules/**',
      '**/coverage/**',
      'apps/dashboard/.next/**',
      'packages/db/src/generated/**',
      'challenges/node-crud/**',
    ],
  },

  // ── Node globals for this config file ────────────────────────────────────
  // eslint.config.mjs runs in Node; declare the globals it uses so no-undef passes.
  {
    files: ['eslint.config.mjs'],
    languageOptions: { globals: nodeGlobals },
  },

  // ── Base JS recommended (applies to all JS/TS files) ─────────────────────
  js.configs.recommended,

  // ── TypeScript recommended WITHOUT type info (config files, etc.) ─────────
  // Applied broadly to .ts files; type-aware rules are layered on per-workspace
  // below so only files with a known tsconfig.json get type-checked rules.
  ...tseslint.configs.recommended,

  // ── Type-aware rules for packages/shared ─────────────────────────────────
  {
    files: ['packages/shared/src/**/*.ts'],
    extends: [...tseslint.configs.recommendedTypeChecked],
    languageOptions: {
      parserOptions: {
        // Each workspace has its own tsconfig so the type program is scoped correctly.
        // process.cwd() is the monorepo root when ESLint runs from there.
        project: resolve(process.cwd(), 'packages/shared/tsconfig.lint.json'),
        tsconfigRootDir: process.cwd(),
      },
    },
  },

  // ── Type-aware rules for packages/auth ───────────────────────────────────
  {
    files: ['packages/auth/src/**/*.ts'],
    extends: [...tseslint.configs.recommendedTypeChecked],
    languageOptions: {
      parserOptions: {
        project: resolve(process.cwd(), 'packages/auth/tsconfig.lint.json'),
        tsconfigRootDir: process.cwd(),
      },
    },
  },

  // ── Type-aware rules for packages/github ─────────────────────────────────
  {
    files: ['packages/github/src/**/*.ts'],
    extends: [...tseslint.configs.recommendedTypeChecked],
    languageOptions: {
      parserOptions: {
        project: resolve(process.cwd(), 'packages/github/tsconfig.lint.json'),
        tsconfigRootDir: process.cwd(),
      },
    },
  },

  // ── Type-aware rules for packages/db ─────────────────────────────────────
  {
    files: ['packages/db/src/**/*.ts'],
    extends: [...tseslint.configs.recommendedTypeChecked],
    languageOptions: {
      parserOptions: {
        project: resolve(process.cwd(), 'packages/db/tsconfig.lint.json'),
        tsconfigRootDir: process.cwd(),
      },
    },
  },

  // ── Type-aware rules for packages/queue ──────────────────────────────────
  {
    files: ['packages/queue/src/**/*.ts'],
    extends: [...tseslint.configs.recommendedTypeChecked],
    languageOptions: {
      parserOptions: {
        project: resolve(process.cwd(), 'packages/queue/tsconfig.lint.json'),
        tsconfigRootDir: process.cwd(),
      },
    },
  },

  // ── Type-aware rules for packages/sandbox ────────────────────────────────
  {
    files: ['packages/sandbox/src/**/*.ts'],
    extends: [...tseslint.configs.recommendedTypeChecked],
    languageOptions: {
      parserOptions: {
        project: resolve(process.cwd(), 'packages/sandbox/tsconfig.lint.json'),
        tsconfigRootDir: process.cwd(),
      },
    },
  },

  // ── Type-aware rules for packages/runners ────────────────────────────────
  {
    files: ['packages/runners/src/**/*.ts'],
    extends: [...tseslint.configs.recommendedTypeChecked],
    languageOptions: {
      parserOptions: {
        project: resolve(process.cwd(), 'packages/runners/tsconfig.lint.json'),
        tsconfigRootDir: process.cwd(),
      },
    },
  },

  // ── Type-aware rules for packages/scoring ────────────────────────────────
  {
    files: ['packages/scoring/src/**/*.ts'],
    extends: [...tseslint.configs.recommendedTypeChecked],
    languageOptions: {
      parserOptions: {
        project: resolve(process.cwd(), 'packages/scoring/tsconfig.lint.json'),
        tsconfigRootDir: process.cwd(),
      },
    },
  },

  // ── Type-aware rules for packages/feedback ───────────────────────────────
  {
    files: ['packages/feedback/src/**/*.ts'],
    extends: [...tseslint.configs.recommendedTypeChecked],
    languageOptions: {
      parserOptions: {
        project: resolve(process.cwd(), 'packages/feedback/tsconfig.lint.json'),
        tsconfigRootDir: process.cwd(),
      },
    },
  },

  // ── Type-aware rules for packages/similarity ─────────────────────────────
  {
    files: ['packages/similarity/src/**/*.ts'],
    extends: [...tseslint.configs.recommendedTypeChecked],
    languageOptions: {
      parserOptions: {
        project: resolve(process.cwd(), 'packages/similarity/tsconfig.lint.json'),
        tsconfigRootDir: process.cwd(),
      },
    },
  },

  // ── Type-aware rules for apps/api ─────────────────────────────────────────
  {
    files: ['apps/api/src/**/*.ts'],
    extends: [...tseslint.configs.recommendedTypeChecked],
    languageOptions: {
      parserOptions: {
        project: resolve(process.cwd(), 'apps/api/tsconfig.lint.json'),
        tsconfigRootDir: process.cwd(),
      },
    },
  },

  // ── Type-aware rules for apps/worker ──────────────────────────────────────
  {
    files: ['apps/worker/src/**/*.ts'],
    extends: [...tseslint.configs.recommendedTypeChecked],
    languageOptions: {
      parserOptions: {
        project: resolve(process.cwd(), 'apps/worker/tsconfig.lint.json'),
        tsconfigRootDir: process.cwd(),
      },
    },
  },

  // ── Type-aware rules for apps/dashboard ───────────────────────────────────
  {
    files: ['apps/dashboard/src/**/*.ts', 'apps/dashboard/src/**/*.tsx'],
    extends: [...tseslint.configs.recommendedTypeChecked],
    languageOptions: {
      parserOptions: {
        project: resolve(process.cwd(), 'apps/dashboard/tsconfig.lint.json'),
        tsconfigRootDir: process.cwd(),
      },
    },
  },

  // ── Project-wide extra rules ───────────────────────────────────────────────
  {
    files: ['**/*.ts'],
    rules: {
      // Disallow `any`; forces explicit typing that the strict mode already encourages.
      '@typescript-eslint/no-explicit-any': 'error',

      // Dead variables are noise; allow underscore-prefixed names for intentional ignores.
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],

      // Coercive equality hides type bugs; always use === / !==.
      eqeqeq: 'error',

      // We use the shared pino logger; console.* bypasses structured logging.
      'no-console': 'warn',
    },
  },

  // Type-aware extra rules (only on workspace src/ files that have a tsconfig)
  {
    files: ['packages/*/src/**/*.ts', 'apps/*/src/**/*.ts', 'apps/dashboard/src/**/*.tsx'],
    rules: {
      // Unhandled promise rejections are silent bugs; always await or catch.
      '@typescript-eslint/no-floating-promises': 'error',
    },
  },

  // ── Disable formatting rules that conflict with Prettier ──────────────────
  // Must be last so it overrides everything above.
  prettier,
);
