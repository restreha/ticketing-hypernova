import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from 'pg';

export const APP_DB_ROLE = 'ticketing_app';
const MIGRATIONS_DIR = join(__dirname, 'migrations');
// Clave arbitraria para pg_advisory_lock: evita que dos instancias migren a la vez.
const LOCK_KEY = 728_311_001;

type Log = (msg: string) => void;

/**
 * Aplica las migraciones SQL versionadas (src/db/migrations/NNN_nombre.sql) en orden,
 * cada una en su propia transacción, y registra las aplicadas en schema_migrations.
 * Luego asegura el rol de la aplicación con permisos mínimos.
 */
export async function runMigrations(ownerUrl: string, appDbPassword: string, log: Log = console.log): Promise<string[]> {
  const client = new Client({ connectionString: ownerUrl });
  await client.connect();
  const applied: string[] = [];
  try {
    await client.query('SELECT pg_advisory_lock($1)', [LOCK_KEY]);
    await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
      version text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`);
    const done = new Set((await client.query('SELECT version FROM schema_migrations')).rows.map((r) => r.version));
    const files = readdirSync(MIGRATIONS_DIR).filter((f) => /^\d+_.+\.sql$/.test(f)).sort();
    for (const file of files) {
      const version = file.replace(/\.sql$/, '');
      if (done.has(version)) continue;
      const sql = readFileSync(join(MIGRATIONS_DIR, file), 'utf8');
      await client.query('BEGIN');
      try {
        await client.query(sql);
        await client.query('INSERT INTO schema_migrations(version) VALUES ($1)', [version]);
        await client.query('COMMIT');
      } catch (e) {
        await client.query('ROLLBACK');
        throw new Error(`Migración ${file} falló: ${(e as Error).message}`);
      }
      applied.push(version);
      log(`migración aplicada: ${version}`);
    }
    if (appDbPassword) await ensureAppRole(client, appDbPassword);
  } finally {
    await client.query('SELECT pg_advisory_unlock($1)', [LOCK_KEY]).catch(() => undefined);
    await client.end();
  }
  return applied;
}

/** Rol de runtime: CRUD sobre tablas de negocio, pero solo SELECT/INSERT sobre audit_log. */
async function ensureAppRole(client: Client, password: string) {
  const exists = await client.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [APP_DB_ROLE]);
  const pw = password.replace(/'/g, "''");
  if (exists.rowCount === 0) {
    await client.query(`CREATE ROLE ${APP_DB_ROLE} LOGIN PASSWORD '${pw}'`);
  } else {
    await client.query(`ALTER ROLE ${APP_DB_ROLE} WITH LOGIN PASSWORD '${pw}'`);
  }
  const db = (await client.query('SELECT current_database() AS d')).rows[0].d;
  await client.query(`GRANT CONNECT ON DATABASE "${db}" TO ${APP_DB_ROLE}`);
  await client.query(`GRANT USAGE ON SCHEMA public TO ${APP_DB_ROLE}`);
  await client.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${APP_DB_ROLE}`);
  await client.query(`GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO ${APP_DB_ROLE}`);
  await client.query(`REVOKE UPDATE, DELETE, TRUNCATE ON audit_log FROM ${APP_DB_ROLE}`);
  await client.query(`REVOKE ALL ON schema_migrations FROM ${APP_DB_ROLE}`);
  await client.query(`GRANT SELECT ON schema_migrations TO ${APP_DB_ROLE}`);
}
