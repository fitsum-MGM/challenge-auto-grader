import { hashPassword } from '@grader/auth';
import { createDbClient } from './index.js';
import { runSeed } from './seed.js';

const MIN_SEED_PASSWORD_LENGTH = 12;

async function main(): Promise<void> {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    process.stderr.write('ERROR: DATABASE_URL environment variable is required to run db:seed.\n');
    process.exitCode = 1;
    return;
  }

  const rawReviewerPassword = process.env.SEED_REVIEWER_PASSWORD;
  let reviewerPasswordHash: string | undefined;
  if (rawReviewerPassword !== undefined) {
    if (rawReviewerPassword.length < MIN_SEED_PASSWORD_LENGTH) {
      process.stderr.write(
        `ERROR: SEED_REVIEWER_PASSWORD must be at least ${MIN_SEED_PASSWORD_LENGTH} characters.\n`,
      );
      process.exitCode = 1;
      return;
    }
    reviewerPasswordHash = await hashPassword(rawReviewerPassword);
  }

  const client = createDbClient(databaseUrl);
  try {
    const summary = await runSeed(client, { reviewerPasswordHash });
    process.stdout.write(`Seed complete: ${JSON.stringify(summary)}\n`);
  } finally {
    await client.$disconnect();
  }
}

main().catch((err: unknown) => {
  process.stderr.write(`Seed failed: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exitCode = 1;
});
