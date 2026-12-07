import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from './generated/prisma/client.js';

export * from './generated/prisma/client.js';
export * from './errors.js';
export * from './retention.js';
export * from './seed.js';
export * from './status-transitions.js';
export * from './submission-repository.js';
export { assertTestDatabaseUrl, truncateAllTables } from './test-guard.js';

/**
 * Create a PrismaClient configured for PostgreSQL without connecting at import time.
 */
export function createDbClient(databaseUrl: string): PrismaClient {
  const adapter = new PrismaPg({ connectionString: databaseUrl });
  return new PrismaClient({ adapter });
}
