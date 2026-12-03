/** Canal de PostgreSQL donde ScannerService publica cada escaneo procesado. */
export const ACCESS_CHANNEL = 'access_events';

export interface AccessNotice {
  eventId: string;
  scanId: string;
  gateId: string;
  deviceId: string;
  ticketId: string | null;
  localResult: string;
  outcome: string;
  scannedAt: string;
}

