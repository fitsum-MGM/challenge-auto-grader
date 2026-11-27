import { defineConfig } from 'prisma/config';

export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: {
    path: 'prisma/migrations',
  },
  datasource: {
    // Read directly from process.env so `prisma generate` works without DATABASE_URL set.
    url: process.env.DATABASE_URL ?? '',
  },
});
