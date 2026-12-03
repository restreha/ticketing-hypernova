import { loadConfig } from '../config/config';
import { runMigrations } from './migrate';

const cfg = loadConfig();
runMigrations(cfg.migrationDatabaseUrl, cfg.appDbPassword)
  .then((applied) => {
    console.log(applied.length ? `aplicadas: ${applied.join(', ')}` : 'sin migraciones pendientes');
    process.exit(0);
  })
  .catch((e) => {
    console.error(e);
    process.exit(1);
  });
