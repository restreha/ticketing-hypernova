import { loadConfig } from '../config/config';
import { runMigrations } from '../db/migrate';
import { runSeed } from './seed';

const cfg = loadConfig();
const file = process.argv[2] ?? cfg.seedFile;
runMigrations(cfg.migrationDatabaseUrl, cfg.appDbPassword)
  .then(() => runSeed(cfg.migrationDatabaseUrl, file))
  .then(() => process.exit(0))
  .catch((e) => {
    console.error(e);
    process.exit(1);
  });
