import type { PrismaClient } from './generated/prisma/client.js';

const ALL_TABLES = [
  'audit_log',
  'submission_statuses',
  'pr_comments',
  'score_adjustments',
  'similarity_flags',
  'results',
  'grading_runs',
  'submissions',
  'candidates',
  'challenges',
  'users',
] as const;

/**
 * Test-only helper: validate that a database connection URL targets a test database
 * (name ending in "_test"). Throws before any database connection is attempted.
 */
export function assertTestDatabaseUrl(url: string | undefined): string {
  if (!url) {
    throw new Error('TEST_DATABASE_URL must be set and point to a *_test database');
  }

  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error('TEST_DATABASE_URL is not a valid URL');
  }

  const dbName = parsed.pathname.replace(/^\/+/, '');
  if (!dbName.endsWith('_test')) {
    throw new Error(`Refusing to run tests against non-test database "${dbName}"`);
  }

  return url;
}

/**
 * Test-only helper: truncate all application tables with CASCADE so integration
 * tests start from a clean database state. Refuses to run unless the connected
 * database name ends in "_test".
 */
export async function truncateAllTables(client: PrismaClient): Promise<void> {
  const rows = await client.$queryRaw<Array<{ current_database: string }>>`
    SELECT current_database()
  `;
  const dbName = rows[0]?.current_database;
  if (!dbName || !dbName.endsWith('_test')) {
    throw new Error(`Refusing to truncate tables in non-test database "${dbName ?? 'unknown'}"`);
  }

  await client.$executeRawUnsafe(`TRUNCATE TABLE ${ALL_TABLES.join(', ')} CASCADE`);
}
