import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { assertTestDatabaseUrl } from '@grader/db';

const dbPkgRoot = resolve(__dirname, '../../../packages/db');

/**
 * Validate TEST_DATABASE_URL and apply Prisma migrations before any worker test file runs.
 */
export default function setup(): void {
  const testDatabaseUrl = assertTestDatabaseUrl(process.env.TEST_DATABASE_URL);

  execFileSync('npx', ['prisma', 'migrate', 'deploy'], {
    cwd: dbPkgRoot,
    env: { ...process.env, DATABASE_URL: testDatabaseUrl },
    stdio: 'inherit',
  });
}
