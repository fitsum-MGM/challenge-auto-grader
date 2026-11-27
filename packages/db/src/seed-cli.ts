import { createDbClient } from './index.js';
import { runSeed } from './seed.js';

async function main(): Promise<void> {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    process.stderr.write('ERROR: DATABASE_URL environment variable is required to run db:seed.\n');
    process.exitCode = 1;
    return;
  }

  const client = createDbClient(databaseUrl);
  try {
    const summary = await runSeed(client);
    process.stdout.write(`Seed complete: ${JSON.stringify(summary)}\n`);
  } finally {
    await client.$disconnect();
  }
}

main().catch((err: unknown) => {
  process.stderr.write(`Seed failed: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exitCode = 1;
});
