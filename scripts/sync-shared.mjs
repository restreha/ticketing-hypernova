// Copia shared/ticket-token.ts a backend y mobile. Ejecutar tras editar el archivo fuente.
import { copyFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const src = join(root, 'shared', 'ticket-token.ts');
for (const dest of ['backend/src/crypto/ticket-token.ts', 'mobile/src/shared/ticket-token.ts']) {
  mkdirSync(dirname(join(root, dest)), { recursive: true });
  copyFileSync(src, join(root, dest));
  console.log(`copiado -> ${dest}`);
}
