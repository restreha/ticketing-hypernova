import { ScannerSession } from './scanner-store';

/** Turno activo compartido entre la pantalla de configuración y la de escaneo. */
let current: ScannerSession | null = null;

export function setCurrentSession(s: ScannerSession | null) {
  current = s;
}

export function getCurrentSession() {
  return current;
}
