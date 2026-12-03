-- 001_init: esquema base de ticketing y control de acceso.
-- Convenciones: dinero en centésimos (integer), tiempos en timestamptz (UTC),
-- ids uuid generados por el servidor salvo los escaneos (id generado en el dispositivo).

CREATE EXTENSION IF NOT EXISTS citext;
CREATE EXTENSION IF NOT EXISTS btree_gist;

-- ---------------------------------------------------------------- usuarios y sesiones
CREATE TYPE user_role AS ENUM ('attendee', 'staff', 'organizer', 'admin');

CREATE TABLE users (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email         citext NOT NULL UNIQUE,
  password_hash text   NOT NULL,
  full_name     text   NOT NULL,
  role          user_role NOT NULL DEFAULT 'attendee',
  created_at    timestamptz NOT NULL DEFAULT now()
);

-- Una sesión = una familia de refresh tokens. Revocar la sesión invalida el
-- access token (se consulta en cada request) y todos sus refresh tokens.
CREATE TABLE sessions (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id        uuid NOT NULL REFERENCES users(id),
  created_at     timestamptz NOT NULL DEFAULT now(),
  revoked_at     timestamptz,
  revoked_reason text,
  user_agent     text
);
CREATE INDEX sessions_user_idx ON sessions (user_id);

CREATE TABLE refresh_tokens (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id  uuid NOT NULL REFERENCES sessions(id),
  token_hash  bytea NOT NULL UNIQUE,          -- sha256 del token opaco; el token nunca se guarda en claro
  expires_at  timestamptz NOT NULL,
  used_at     timestamptz,                    -- rotación: un refresh se usa una sola vez
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX refresh_tokens_session_idx ON refresh_tokens (session_id);

-- ---------------------------------------------------------------- eventos
CREATE TABLE events (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organizer_id          uuid NOT NULL REFERENCES users(id),
  name                  text NOT NULL,
  description           text NOT NULL DEFAULT '',
  venue                 text NOT NULL DEFAULT '',
  starts_at             timestamptz NOT NULL,
  ends_at               timestamptz NOT NULL,
  refund_deadline       timestamptz NOT NULL,
  max_tickets_per_user  integer NOT NULL CHECK (max_tickets_per_user BETWEEN 1 AND 50),
  status                text NOT NULL DEFAULT 'published' CHECK (status IN ('draft', 'published', 'cancelled')),
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now(),
  CHECK (ends_at > starts_at),
  CHECK (refund_deadline <= starts_at)
);
CREATE INDEX events_organizer_idx ON events (organizer_id);
CREATE INDEX events_published_start_idx ON events (starts_at, id) WHERE status = 'published';

-- INVARIANTE 1. sold y reserved son contadores mantenidos en la misma transacción
-- que crea/expira/paga reservas. La restricción CHECK es la última barrera: aunque
-- un bug intentara sobrevender, PostgreSQL rechaza la fila.
CREATE TABLE zones (
  id        uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id  uuid NOT NULL REFERENCES events(id),
  name      text NOT NULL,
  capacity  integer NOT NULL CHECK (capacity >= 0),
  sold      integer NOT NULL DEFAULT 0 CHECK (sold >= 0),
  reserved  integer NOT NULL DEFAULT 0 CHECK (reserved >= 0),
  CONSTRAINT zone_capacity_not_exceeded CHECK (sold + reserved <= capacity),
  UNIQUE (event_id, name)
);

CREATE TYPE price_phase_kind AS ENUM ('presale', 'general', 'box_office');

-- Fases de precio por zona. La restricción EXCLUDE impide fases solapadas en una
-- misma zona, así "la fase vigente" siempre es única.
CREATE TABLE price_phases (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  zone_id     uuid NOT NULL REFERENCES zones(id),
  kind        price_phase_kind NOT NULL,
  price_cents integer NOT NULL CHECK (price_cents >= 0),
  starts_at   timestamptz NOT NULL,
  ends_at     timestamptz NOT NULL,
  CHECK (ends_at > starts_at),
  CONSTRAINT price_phases_no_overlap EXCLUDE USING gist (zone_id WITH =, tstzrange(starts_at, ends_at) WITH &&)
);

CREATE TABLE gates (
  id        uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id  uuid NOT NULL REFERENCES events(id),
  name      text NOT NULL,
  UNIQUE (event_id, name)
);

-- Zonas que admite una puerta. Sin filas = la puerta admite todas las zonas.
CREATE TABLE gate_zones (
  gate_id uuid NOT NULL REFERENCES gates(id) ON DELETE CASCADE,
  zone_id uuid NOT NULL REFERENCES zones(id),
  PRIMARY KEY (gate_id, zone_id)
);

CREATE TABLE event_staff (
  event_id   uuid NOT NULL REFERENCES events(id),
  user_id    uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (event_id, user_id)
);
CREATE INDEX event_staff_user_idx ON event_staff (user_id);

-- ---------------------------------------------------------------- compra
-- Límite por cuenta y evento, aplicado con el mismo patrón atómico que el aforo.
-- held = entradas reservadas vigentes + compradas (no reembolsadas) por el usuario.
CREATE TABLE user_event_counters (
  user_id  uuid NOT NULL REFERENCES users(id),
  event_id uuid NOT NULL REFERENCES events(id),
  held     integer NOT NULL DEFAULT 0 CHECK (held >= 0),
  PRIMARY KEY (user_id, event_id)
);

CREATE TYPE reservation_status AS ENUM ('active', 'paid', 'expired', 'cancelled');

CREATE TABLE reservations (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id          uuid NOT NULL REFERENCES users(id),
  event_id         uuid NOT NULL REFERENCES events(id),
  zone_id          uuid NOT NULL REFERENCES zones(id),
  quantity         integer NOT NULL CHECK (quantity BETWEEN 1 AND 10),
  phase_kind       price_phase_kind NOT NULL,
  unit_price_cents integer NOT NULL CHECK (unit_price_cents >= 0),
  total_cents      integer NOT NULL,
  currency         char(3) NOT NULL DEFAULT 'USD',
  status           reservation_status NOT NULL DEFAULT 'active',
  expires_at       timestamptz NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  resolved_at      timestamptz,
  CHECK (total_cents = unit_price_cents * quantity)
);
-- El job de expiración busca solo reservas activas por fecha: índice parcial pequeño.
CREATE INDEX reservations_active_expiry_idx ON reservations (expires_at) WHERE status = 'active';
CREATE INDEX reservations_active_zone_idx ON reservations (zone_id, expires_at) WHERE status = 'active';
CREATE INDEX reservations_user_idx ON reservations (user_id, created_at DESC);
CREATE INDEX reservations_event_created_idx ON reservations (event_id, created_at);

CREATE TYPE payment_status AS ENUM ('succeeded', 'failed', 'refunded', 'partially_refunded');

CREATE TABLE payments (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  reservation_id  uuid NOT NULL REFERENCES reservations(id),
  user_id         uuid NOT NULL REFERENCES users(id),
  amount_cents    integer NOT NULL CHECK (amount_cents >= 0),
  refunded_cents  integer NOT NULL DEFAULT 0 CHECK (refunded_cents >= 0),
  status          payment_status NOT NULL,
  outcome         text NOT NULL CHECK (outcome IN ('issued', 'issued_late', 'refunded_late', 'declined')),
  provider_ref    text NOT NULL,
  failure_code    text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  CHECK (refunded_cents <= amount_cents)
);
-- INVARIANTE 2. A lo sumo un cobro exitoso por reserva, garantizado por la base de datos.
CREATE UNIQUE INDEX payments_one_charge_per_reservation ON payments (reservation_id) WHERE status <> 'failed';
CREATE INDEX payments_user_idx ON payments (user_id, created_at DESC);

-- Claves de idempotencia (patrón Idempotency-Key de Stripe).
CREATE TABLE idempotency_keys (
  user_id       uuid NOT NULL REFERENCES users(id),
  scope         text NOT NULL,
  key           text NOT NULL,
  request_hash  text NOT NULL,
  status_code   integer NOT NULL,
  response      jsonb NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, scope, key)
);
CREATE INDEX idempotency_keys_created_idx ON idempotency_keys (created_at);

-- ---------------------------------------------------------------- entradas
CREATE TYPE ticket_status AS ENUM ('valid', 'used', 'refunded', 'voided');

CREATE TABLE tickets (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id          uuid NOT NULL REFERENCES events(id),
  zone_id           uuid NOT NULL REFERENCES zones(id),
  reservation_id    uuid REFERENCES reservations(id),
  payment_id        uuid REFERENCES payments(id),
  purchaser_id      uuid NOT NULL REFERENCES users(id),
  owner_id          uuid NOT NULL REFERENCES users(id),
  price_cents       integer NOT NULL CHECK (price_cents >= 0),
  status            ticket_status NOT NULL DEFAULT 'valid',
  -- INVARIANTE 3. version sube al transferir o al cambiar el dispositivo titular;
  -- los escáneres rechazan certificados con versión menor a la vigente.
  version           integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  holder_public_key bytea CHECK (holder_public_key IS NULL OR length(holder_public_key) = 32),
  used_at           timestamptz,
  used_scan_id      uuid,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX tickets_owner_idx ON tickets (owner_id, created_at DESC);
CREATE INDEX tickets_purchaser_idx ON tickets (purchaser_id);
CREATE INDEX tickets_event_status_idx ON tickets (event_id, status);
CREATE INDEX tickets_event_created_idx ON tickets (event_id, created_at DESC, id DESC);

CREATE TYPE transfer_status AS ENUM ('pending', 'accepted', 'cancelled');

CREATE TABLE ticket_transfers (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  ticket_id    uuid NOT NULL REFERENCES tickets(id),
  from_user_id uuid NOT NULL REFERENCES users(id),
  to_email     citext NOT NULL,
  to_user_id   uuid REFERENCES users(id),
  status       transfer_status NOT NULL DEFAULT 'pending',
  created_at   timestamptz NOT NULL DEFAULT now(),
  resolved_at  timestamptz
);
CREATE UNIQUE INDEX ticket_transfers_one_pending ON ticket_transfers (ticket_id) WHERE status = 'pending';
CREATE INDEX ticket_transfers_to_email_idx ON ticket_transfers (to_email) WHERE status = 'pending';
CREATE INDEX ticket_transfers_from_idx ON ticket_transfers (from_user_id, created_at DESC);

CREATE TABLE refunds (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  payment_id   uuid NOT NULL REFERENCES payments(id),
  ticket_id    uuid REFERENCES tickets(id),
  amount_cents integer NOT NULL CHECK (amount_cents >= 0),
  reason       text NOT NULL,
  actor_id     uuid REFERENCES users(id),
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX refunds_one_per_ticket ON refunds (ticket_id) WHERE ticket_id IS NOT NULL;

-- Feed incremental de revocaciones que bajan los escáneres (seq monotónico).
--   superseded: certificados con version < min_version dejan de valer (transferencia / cambio de dispositivo)
--   revoked:    la entrada completa deja de valer (reembolso / anulación)
--   used:       la entrada ya ingresó por otra puerta (se propaga tras sincronizar)
CREATE TABLE revocations (
  seq         bigserial PRIMARY KEY,
  event_id    uuid NOT NULL REFERENCES events(id),
  ticket_id   uuid NOT NULL REFERENCES tickets(id),
  kind        text NOT NULL CHECK (kind IN ('superseded', 'revoked', 'used')),
  min_version integer NOT NULL,
  reason      text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX revocations_event_seq_idx ON revocations (event_id, seq);

-- ---------------------------------------------------------------- acceso
CREATE TABLE devices (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name                text NOT NULL,
  platform            text NOT NULL DEFAULT 'unknown',
  registered_by       uuid NOT NULL REFERENCES users(id),
  created_at          timestamptz NOT NULL DEFAULT now(),
  last_sync_at        timestamptz,
  last_revocation_seq bigint NOT NULL DEFAULT 0,
  pending_reported    integer NOT NULL DEFAULT 0
);

CREATE TABLE shifts (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  device_id  uuid NOT NULL REFERENCES devices(id),
  staff_id   uuid NOT NULL REFERENCES users(id),
  event_id   uuid NOT NULL REFERENCES events(id),
  gate_id    uuid NOT NULL REFERENCES gates(id),
  started_at timestamptz NOT NULL DEFAULT now(),
  ended_at   timestamptz
);
CREATE INDEX shifts_event_idx ON shifts (event_id, started_at DESC);

CREATE TABLE scans (
  id              uuid PRIMARY KEY,            -- generado en el dispositivo: reenviar el lote no duplica
  device_id       uuid NOT NULL REFERENCES devices(id),
  shift_id        uuid NOT NULL REFERENCES shifts(id),
  staff_id        uuid NOT NULL REFERENCES users(id),
  event_id        uuid NOT NULL REFERENCES events(id),
  gate_id         uuid NOT NULL REFERENCES gates(id),
  ticket_id       uuid,                        -- null si el código no se pudo leer
  ticket_version  integer,
  local_result    text NOT NULL CHECK (local_result IN ('valid', 'already_used', 'revoked', 'expired_code', 'wrong_event', 'wrong_zone', 'invalid_signature', 'malformed')),
  server_outcome  text NOT NULL CHECK (server_outcome IN ('entry', 'duplicate_entry', 'rejected', 'entry_after_revocation')),
  scanned_at      timestamptz NOT NULL,        -- reloj del dispositivo
  received_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX scans_event_scanned_idx ON scans (event_id, scanned_at);
CREATE INDEX scans_ticket_idx ON scans (ticket_id) WHERE ticket_id IS NOT NULL;
CREATE INDEX scans_device_idx ON scans (device_id, received_at DESC);

CREATE TYPE incident_kind AS ENUM ('double_entry', 'invalid_signature', 'scanner_desync', 'purchase_spike', 'entry_after_revocation');

CREATE TABLE incidents (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id    uuid REFERENCES events(id),
  kind        incident_kind NOT NULL,
  severity    text NOT NULL CHECK (severity IN ('low', 'medium', 'high')),
  ticket_id   uuid REFERENCES tickets(id),
  device_id   uuid REFERENCES devices(id),
  details     jsonb NOT NULL DEFAULT '{}',
  created_at  timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz,
  resolved_by uuid REFERENCES users(id)
);
CREATE INDEX incidents_event_created_idx ON incidents (event_id, created_at DESC, id DESC);
-- Evita abrir dos incidentes de desincronización para el mismo dispositivo.
CREATE UNIQUE INDEX incidents_one_open_desync_per_device ON incidents (device_id) WHERE kind = 'scanner_desync' AND resolved_at IS NULL;

-- ---------------------------------------------------------------- auditoría
CREATE TABLE audit_log (
  id          bigserial PRIMARY KEY,
  actor_id    uuid REFERENCES users(id),
  actor_role  user_role,
  action      text NOT NULL,
  entity_type text NOT NULL,
  entity_id   text,
  event_id    uuid,
  details     jsonb NOT NULL DEFAULT '{}',
  request_id  text,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX audit_log_event_idx ON audit_log (event_id, id DESC);

-- Registro de solo inserción: el trigger bloquea UPDATE/DELETE/TRUNCATE incluso para
-- el dueño de la tabla, y además el rol de la aplicación no tiene esos permisos (ver migrator).
CREATE FUNCTION audit_log_is_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'audit_log es de solo inserción (% bloqueado)', TG_OP USING ERRCODE = 'insufficient_privilege';
END;
$$;
CREATE TRIGGER audit_log_no_update_delete BEFORE UPDATE OR DELETE ON audit_log
  FOR EACH ROW EXECUTE FUNCTION audit_log_is_append_only();
CREATE TRIGGER audit_log_no_truncate BEFORE TRUNCATE ON audit_log
  FOR EACH STATEMENT EXECUTE FUNCTION audit_log_is_append_only();
