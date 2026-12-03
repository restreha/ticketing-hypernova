// Copia los módulos de shared/ a backend y mobile. Ejecutar tras editar un archivo fuente.
import { copyFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
for (const file of ['ticket-token.ts', 'scanner-engine.ts']) {
  const src = join(root, 'shared', file);
  for (const dir of ['backend/src/crypto', 'mobile/src/shared']) {
    const dest = join(dir, file);
    mkdirSync(join(root, dir), { recursive: true });
    copyFileSync(src, join(root, dest));
    console.log(`copiado -> ${dest}`);
  }
}
