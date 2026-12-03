-- Búsqueda de entradas en el portal por email o nombre (ILIKE '%texto%').
-- Un B-tree no sirve para '%texto%'; los índices GIN de trigramas sí. Ver docs/EXPLAIN.md.
CREATE EXTENSION IF NOT EXISTS pg_trgm;
CREATE INDEX users_email_trgm_idx ON users USING gin ((email::text) gin_trgm_ops);
CREATE INDEX users_full_name_trgm_idx ON users USING gin (full_name gin_trgm_ops);
