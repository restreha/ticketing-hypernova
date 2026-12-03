import { ReactNode } from 'react';
import { ApiError } from './api';

export function Loading({ label = 'Cargando…' }: { label?: string }) {
  return <div className="state">{label}</div>;
}

export function ErrorBox({ error, onRetry }: { error: ApiError | Error | null; onRetry?: () => void }) {
  if (!error) return null;
  const code = error instanceof ApiError ? error.code : 'ERROR';
  return (
    <div className="error" role="alert">
      <strong>{code}</strong> {error.message}
      {onRetry && (
        <button className="link" onClick={onRetry}>
          Reintentar
        </button>
      )}
    </div>
  );
}

export function Empty({ children }: { children: ReactNode }) {
  return <div className="state empty">{children}</div>;
}

export function Stat({ label, value, hint }: { label: string; value: ReactNode; hint?: string }) {
  return (
    <div className="stat">
      <div className="stat-label">{label}</div>
      <div className="stat-value">{value}</div>
      {hint && <div className="stat-hint">{hint}</div>}
    </div>
  );
}

export function Badge({ kind, children }: { kind: string; children: ReactNode }) {
  return <span className={`badge badge-${kind}`}>{children}</span>;
}

/** Barra horizontal: vendidas / reservadas / disponibles de una zona. */
export function CapacityBar({ capacity, sold, reserved }: { capacity: number; sold: number; reserved: number }) {
  const pct = (n: number) => (capacity ? (n / capacity) * 100 : 0);
  return (
    <div className="bar" title={`${sold} vendidas, ${reserved} reservadas, ${capacity - sold - reserved} disponibles`}>
      <div className="bar-sold" style={{ width: `${pct(sold)}%` }} />
      <div className="bar-reserved" style={{ width: `${pct(reserved)}%` }} />
    </div>
  );
}

export const TICKET_STATUS: Record<string, string> = { valid: 'Válida', used: 'Usada', refunded: 'Reembolsada', voided: 'Anulada' };
export const INCIDENT_KIND: Record<string, string> = {
  double_entry: 'Doble ingreso',
  invalid_signature: 'Firma inválida',
  scanner_desync: 'Escáner desincronizado',
  purchase_spike: 'Pico de compras',
  entry_after_revocation: 'Ingreso tras revocación',
};
export const PHASE: Record<string, string> = { presale: 'Preventa', general: 'General', box_office: 'Taquilla' };
