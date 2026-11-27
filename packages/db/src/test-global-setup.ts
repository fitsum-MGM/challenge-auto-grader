import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { assertTestDatabaseUrl } from './test-guard.js';

const pkgRoot = resolve(__dirname, '..');

/**
 * Validate TEST_DATABASE_URL and apply Prisma migrations before any test file runs.
 */
export default function setup(): void {
  const testDatabaseUrl = assertTestDatabaseUrl(process.env.TEST_DATABASE_URL);

  execFileSync('npx', ['prisma', 'migrate', 'deploy'], {
    cwd: pkgRoot,
    env: { ...process.env, DATABASE_URL: testDatabaseUrl },
    stdio: 'inherit',
  });
}
