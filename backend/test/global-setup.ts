import { Client } from 'pg';
import { runMigrations } from '../src/db/migrate';

/**
 * Crea una base de datos limpia para la corrida de pruebas y aplica las migraciones.
 * Requiere un PostgreSQL accesible con TEST_ADMIN_DATABASE_URL (superusuario), por defecto
 * postgres://postgres:postgres@localhost:5432/postgres. Ver README > Pruebas.
 */
export default async function globalSetup() {
  const adminUrl = process.env.TEST_ADMIN_DATABASE_URL ?? 'postgres://postgres:postgres@localhost:5432/postgres';
  const dbName = process.env.TEST_DB_NAME ?? 'ticketing_test';
  const admin = new Client({ connectionString: adminUrl });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
  await admin.query(`CREATE DATABASE ${dbName}`);
  await admin.end();
  const ownerUrl = withDb(adminUrl, dbName);
  await runMigrations(ownerUrl, 'test-app-password', () => undefined);
  process.env.TEST_OWNER_DATABASE_URL = ownerUrl;
}

export function withDb(url: string, db: string) {
  const u = new URL(url);
  u.pathname = `/${db}`;
  return u.toString();
}
