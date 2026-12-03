import { readFileSync } from 'node:fs';

/**
 * Configuración tomada de variables de entorno.
 * Para cada secreto X se acepta X (valor) o X_FILE (ruta a un archivo), patrón
 * compatible con Docker secrets. Los secretos NO tienen valor por defecto: si
 * faltan, el proceso no arranca.
 */
function raw(name: string): string | undefined {
  const direct = process.env[name];
  if (direct !== undefined && direct !== '') return direct;
  const file = process.env[`${name}_FILE`];
  if (file) return readFileSync(file, 'utf8').trim();
  return undefined;
}

function required(name: string): string {
  const v = raw(name);
  if (v === undefined) throw new Error(`Falta la variable de entorno ${name} (o ${name}_FILE)`);
  return v;
}

function int(name: string, def: number): number {
  const v = raw(name);
  if (v === undefined) return def;
  const n = Number.parseInt(v, 10);
  if (!Number.isFinite(n)) throw new Error(`${name} debe ser entero`);
  return n;
}

function bool(name: string, def: boolean): boolean {
  const v = raw(name);
  if (v === undefined) return def;
  return ['1', 'true', 'yes'].includes(v.toLowerCase());
}

export interface AppConfig {
  port: number;
  nodeEnv: string;
  /** Conexión del rol de la aplicación (sin permisos de UPDATE/DELETE sobre audit_log). */
  databaseUrl: string;
  /** Conexión del dueño del esquema; solo se usa para migrar al arrancar. */
  migrationDatabaseUrl: string;
  appDbPassword: string;
  migrateOnBoot: boolean;
  seedOnBoot: boolean;
  seedFile: string;
  jwtAccessSecret: string;
  accessTokenTtlSec: number;
  refreshTokenTtlSec: number;
  issuerSigningKey: string;
  issuerPreviousPublicKeys: string[];
  reservationTtlSec: number;
  expirySweepIntervalMs: number;
  idempotencyTtlHours: number;
  codeMaxAgeSec: number;
  rateLimitAuthPerMin: number;
  rateLimitAuthPerIpPerMin: number;
  rateLimitPurchasePerMin: number;
  availabilityCacheMs: number;
  spikeThresholdPerMin: number;
  desyncAfterSec: number;
  corsOrigins: string[];
  logLevel: string;
}

/**
 * URLs de conexión. Se aceptan completas (DATABASE_URL / MIGRATION_DATABASE_URL) o por
 * partes (DB_HOST, DB_NAME, DB_OWNER_USER, DB_OWNER_PASSWORD[_FILE], APP_DB_PASSWORD[_FILE]);
 * la forma por partes permite leer las contraseñas desde archivos (docker compose).
 */
function databaseUrls(): { databaseUrl: string; migrationDatabaseUrl: string } {
  const direct = raw('DATABASE_URL');
  if (direct) return { databaseUrl: direct, migrationDatabaseUrl: raw('MIGRATION_DATABASE_URL') ?? direct };
  const host = raw('DB_HOST') ?? 'localhost';
  const port = raw('DB_PORT') ?? '5432';
  const db = required('DB_NAME');
  const enc = encodeURIComponent;
  const owner = `postgres://${enc(required('DB_OWNER_USER'))}:${enc(required('DB_OWNER_PASSWORD'))}@${host}:${port}/${db}`;
  const app = `postgres://ticketing_app:${enc(required('APP_DB_PASSWORD'))}@${host}:${port}/${db}`;
  return { databaseUrl: app, migrationDatabaseUrl: owner };
}

export function loadConfig(): AppConfig {
  return {
    port: int('PORT', 3000),
    nodeEnv: raw('NODE_ENV') ?? 'production',
    ...databaseUrls(),
    appDbPassword: raw('APP_DB_PASSWORD') ?? '',
    migrateOnBoot: bool('MIGRATE_ON_BOOT', true),
    seedOnBoot: bool('SEED_ON_BOOT', false),
    seedFile: raw('SEED_FILE') ?? '/data/datos-prueba-ticketing.json',
    jwtAccessSecret: required('JWT_ACCESS_SECRET'),
    accessTokenTtlSec: int('ACCESS_TOKEN_TTL_SEC', 900),
    refreshTokenTtlSec: int('REFRESH_TOKEN_TTL_SEC', 30 * 24 * 3600),
    issuerSigningKey: required('TICKET_SIGNING_KEY'),
    issuerPreviousPublicKeys: (raw('TICKET_PREVIOUS_PUBLIC_KEYS') ?? '').split(',').map((s) => s.trim()).filter(Boolean),
    reservationTtlSec: int('RESERVATION_TTL_SEC', 600),
    expirySweepIntervalMs: int('EXPIRY_SWEEP_INTERVAL_MS', 5000),
    idempotencyTtlHours: int('IDEMPOTENCY_TTL_HOURS', 24),
    codeMaxAgeSec: int('CODE_MAX_AGE_SEC', 30),
    rateLimitAuthPerMin: int('RATE_LIMIT_AUTH_PER_MIN', 10),
    rateLimitAuthPerIpPerMin: int('RATE_LIMIT_AUTH_PER_IP_PER_MIN', 300),
    rateLimitPurchasePerMin: int('RATE_LIMIT_PURCHASE_PER_MIN', 30),
    availabilityCacheMs: int('AVAILABILITY_CACHE_MS', 1000),
    spikeThresholdPerMin: int('SPIKE_THRESHOLD_PER_MIN', 300),
    desyncAfterSec: int('DESYNC_AFTER_SEC', 600),
    corsOrigins: (raw('CORS_ORIGINS') ?? '').split(',').map((s) => s.trim()).filter(Boolean),
    logLevel: raw('LOG_LEVEL') ?? 'info',
  };
}

export const APP_CONFIG = Symbol('APP_CONFIG');
