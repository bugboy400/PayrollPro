import 'dotenv/config';
import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();

function databaseTarget() {
  const raw = process.env.DATABASE_URL;
  if (!raw) throw new Error('DATABASE_URL is not configured.');
  const url = new URL(raw);
  const database = decodeURIComponent(url.pathname.replace(/^\//, ''));
  return { host: url.hostname, database };
}

async function main() {
  const { host, database } = databaseTarget();
  const allowedHosts = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
  if (process.env.NODE_ENV === 'production') throw new Error('Refusing to reset a production environment.');
  if (!allowedHosts.has(host)) throw new Error(`Refusing to reset non-local database host: ${host}`);
  if (database !== 'payrollpro') throw new Error(`Refusing to reset database "${database}". The expected local test database is exactly "payrollpro".`);
  if (process.env.RESET_PAYROLLPRO_TEST_DATA !== 'YES') {
    throw new Error('No data was changed. Set RESET_PAYROLLPRO_TEST_DATA=YES only after making and checking a fresh pg_dump backup.');
  }

  const migrations = await prisma.$queryRaw`SELECT COUNT(*)::int AS count FROM "_prisma_migrations" WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL`;
  if (!migrations?.[0]?.count) throw new Error('Refusing to reset: no successfully applied Prisma migration history was found.');

  const usersBefore = await prisma.user.count();
  const tables = await prisma.$queryRaw`
    SELECT tablename
    FROM pg_tables
    WHERE schemaname = 'public'
      AND tablename <> '_prisma_migrations'
    ORDER BY tablename
  `;
  if (!tables.length) throw new Error('No application tables were found; nothing was reset.');

  // Identifiers come from PostgreSQL's catalog, not user input. Quote each
  // identifier before constructing the single TRUNCATE statement.
  const quotedTables = tables.map(({ tablename }) => `"public"."${String(tablename).replaceAll('"', '""')}"`).join(', ');
  await prisma.$executeRawUnsafe(`TRUNCATE TABLE ${quotedTables} RESTART IDENTITY CASCADE`);

  const usersAfter = await prisma.user.count();
  const remainingMigrations = await prisma.$queryRaw`SELECT COUNT(*)::int AS count FROM "_prisma_migrations" WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL`;
  if (usersAfter !== 0 || remainingMigrations?.[0]?.count !== migrations[0].count) {
    throw new Error('Post-reset verification failed. Stop and inspect the database before using the application.');
  }

  console.log('PayrollPro local test data reset completed.');
  console.log(`Database: ${database} on ${host}`);
  console.log(`User accounts removed: ${usersBefore}`);
  console.log(`Application tables cleared: ${tables.length}`);
  console.log(`Applied migration records preserved: ${remainingMigrations[0].count}`);
  console.log('Next: run npm run seed, then open the app and complete the one-time /setup flow.');
  console.log('Uploads and private-upload files were not deleted. Review them separately if they contain only disposable test files.');
}

main()
  .catch((error) => {
    console.error(`Test-data reset refused or failed: ${error.message}`);
    process.exitCode = 1;
  })
  .finally(async () => prisma.$disconnect());
