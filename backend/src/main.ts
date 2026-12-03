import 'reflect-metadata';
import { createApp } from './bootstrap';
import { loadConfig } from './config/config';
import { runMigrations } from './db/migrate';
import { runSeed } from './seed/seed';

async function main() {
  const cfg = loadConfig();
  // Migraciones versionadas al arrancar (con el rol dueño del esquema y un advisory lock).
  if (cfg.migrateOnBoot) await runMigrations(cfg.migrationDatabaseUrl, cfg.appDbPassword);
  // Semilla idempotente con el dataset (solo si SEED_ON_BOOT=true).
  if (cfg.seedOnBoot) await runSeed(cfg.migrationDatabaseUrl, cfg.seedFile);
  const app = await createApp();
  await app.listen(cfg.port, '0.0.0.0');
}

main().catch((e) => {
  console.error('fallo al arrancar', e);
  process.exit(1);
});
