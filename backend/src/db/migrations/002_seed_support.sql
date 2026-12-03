-- 002: referencia externa para que la semilla sea idempotente (un evento del dataset
-- se identifica por su clave y no se vuelve a insertar).
ALTER TABLE events ADD COLUMN external_ref text;
CREATE UNIQUE INDEX events_external_ref_uq ON events (external_ref) WHERE external_ref IS NOT NULL;
