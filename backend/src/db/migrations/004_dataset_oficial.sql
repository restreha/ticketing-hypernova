-- Soporte para el dataset oficial (datos-prueba-ticketing.json).

-- Cuentas desactivadas ("activo": false): no pueden iniciar sesión ni refrescar.
ALTER TABLE users ADD COLUMN active boolean NOT NULL DEFAULT true;

-- El staff pertenece a un organizador. Un organizador solo puede asignar a sus eventos
-- staff propio (o staff sin organizador, creado por un admin para uso general).
ALTER TABLE users ADD COLUMN organizer_id uuid REFERENCES users(id);
CREATE INDEX users_organizer_idx ON users (organizer_id) WHERE organizer_id IS NOT NULL;

-- Id de la entrada en el dataset ("entrada_usada": 5): se puede buscar en el portal como #5.
ALTER TABLE tickets ADD COLUMN external_ref text;
CREATE UNIQUE INDEX tickets_external_ref_uq ON tickets (external_ref) WHERE external_ref IS NOT NULL;

-- Marca de importación: la semilla corre una sola vez por dataset y versión, y deja
-- registrado el corrimiento de fechas aplicado (ver README, "Datos de prueba").
CREATE TABLE seed_imports (
  dataset         text PRIMARY KEY,
  reference_time  timestamptz NOT NULL,
  time_shift      interval NOT NULL,
  counts          jsonb NOT NULL,
  imported_at     timestamptz NOT NULL DEFAULT now()
);
