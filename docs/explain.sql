-- Genera volumen sintético DENTRO de una transacción, corre EXPLAIN ANALYZE y hace ROLLBACK.
-- Uso: docker compose exec -T db psql -U ticketing_owner -d ticketing -f - < docs/explain.sql
BEGIN;
-- 1 evento con 200.000 entradas vendidas, 150.000 escaneos y 50.000 reservas históricas.
WITH e AS (
  INSERT INTO events (organizer_id, name, starts_at, ends_at, refund_deadline, max_tickets_per_user)
  SELECT id, 'EXPLAIN masivo', now() + interval '1 day', now() + interval '2 days', now(), 6 FROM users WHERE role = 'organizer' LIMIT 1
  RETURNING id)
INSERT INTO zones (event_id, name, capacity, sold) SELECT id, 'Masiva', 300000, 200000 FROM e;
CREATE TEMP TABLE ctx AS SELECT z.id AS zone_id, z.event_id FROM zones z WHERE z.name = 'Masiva';
INSERT INTO gates (event_id, name) SELECT event_id, 'G' || g FROM ctx, generate_series(1, 6) g;
INSERT INTO users (email, password_hash, full_name)
  SELECT 'masivo' || i || '@explain.test', '!', 'Persona Masiva ' || i FROM generate_series(1, 50000) i;
INSERT INTO tickets (event_id, zone_id, purchaser_id, owner_id, price_cents, status, created_at)
  SELECT c.event_id, c.zone_id, u.id, u.id, 2500, CASE WHEN random() < 0.75 THEN 'used'::ticket_status ELSE 'valid'::ticket_status END,
         now() - (random() * interval '30 days')
    FROM ctx c, (SELECT id, row_number() OVER () AS rn FROM users WHERE email LIKE 'masivo%') u, generate_series(1, 4) k;
INSERT INTO devices (name, registered_by) SELECT 'dev' || i, (SELECT id FROM users WHERE role = 'staff' LIMIT 1) FROM generate_series(1, 6) i;
INSERT INTO shifts (device_id, staff_id, event_id, gate_id)
  SELECT d.id, d.registered_by, c.event_id, g.id FROM ctx c
  JOIN LATERAL (SELECT id, row_number() OVER () rn FROM gates WHERE event_id = c.event_id) g ON true
  JOIN LATERAL (SELECT id, registered_by, row_number() OVER () rn FROM devices WHERE name LIKE 'dev%') d ON d.rn = g.rn;
INSERT INTO scans (id, device_id, shift_id, staff_id, event_id, gate_id, ticket_id, ticket_version, local_result, server_outcome, scanned_at)
  SELECT gen_random_uuid(), s.device_id, s.id, s.staff_id, t.event_id, s.gate_id, t.id, 1, 'valid', 'entry', now() - (random() * interval '6 hours')
    FROM (SELECT id, event_id, row_number() OVER () rn FROM tickets WHERE status = 'used' AND event_id = (SELECT event_id FROM ctx)) t
    JOIN (SELECT *, row_number() OVER () - 1 AS k FROM shifts WHERE event_id = (SELECT event_id FROM ctx)) s ON s.k = t.rn % 6;
INSERT INTO reservations (user_id, event_id, zone_id, quantity, phase_kind, unit_price_cents, total_cents, status, expires_at, created_at)
  SELECT owner_id, event_id, zone_id, 1, 'general', 2500, 2500, 'expired', now() - interval '1 day', now() - interval '1 day'
    FROM tickets WHERE event_id = (SELECT event_id FROM ctx) LIMIT 50000;
ANALYZE;

\echo '=== 1a) ANTES: búsqueda uniendo cada entrada del evento con users y filtrando con ILIKE ==='
EXPLAIN (ANALYZE, BUFFERS, COSTS OFF)
SELECT t.id FROM tickets t
  JOIN users o ON o.id = t.owner_id
  JOIN users p ON p.id = t.purchaser_id
 WHERE t.event_id = (SELECT event_id FROM ctx)
   AND (o.email ILIKE '%masivo4242%' OR o.full_name ILIKE '%masivo4242%' OR p.email ILIKE '%masivo4242%' OR p.full_name ILIKE '%masivo4242%')
 ORDER BY t.created_at DESC, t.id DESC
 LIMIT 51;

\echo '=== 1b) AHORA (forma real de AdminOpsService.searchTickets): personas por trigramas, luego sus entradas ==='
EXPLAIN (ANALYZE, BUFFERS, COSTS OFF)
SELECT t.id, t.status, t.version, t.price_cents, t.created_at, t.used_at,
       z.name AS zone_name, o.email AS owner_email, o.full_name AS owner_name, p.email AS purchaser_email, p.full_name AS purchaser_name
  FROM tickets t
  JOIN (WITH m AS (SELECT id FROM users WHERE email::text ILIKE '%masivo4242%' OR full_name ILIKE '%masivo4242%')
        SELECT x.id FROM m JOIN tickets x ON x.owner_id = m.id WHERE x.event_id = (SELECT event_id FROM ctx)
        UNION
        SELECT x.id FROM m JOIN tickets x ON x.purchaser_id = m.id WHERE x.event_id = (SELECT event_id FROM ctx)) h ON h.id = t.id
  JOIN zones z ON z.id = t.zone_id
  JOIN users o ON o.id = t.owner_id
  JOIN users p ON p.id = t.purchaser_id
 WHERE t.event_id = (SELECT event_id FROM ctx)
 ORDER BY t.created_at DESC, t.id DESC
 LIMIT 51;

\echo '=== 2) Listado de entradas sin filtro, segunda página por cursor (keyset) ==='
EXPLAIN (ANALYZE, BUFFERS, COSTS OFF)
SELECT t.id, t.created_at FROM tickets t
 WHERE t.event_id = (SELECT event_id FROM ctx)
   AND (t.created_at, t.id) < (now() - interval '15 days', 'ffffffff-ffff-ffff-ffff-ffffffffffff'::uuid)
 ORDER BY t.created_at DESC, t.id DESC LIMIT 51;

\echo '=== 3) Reporte de accesos: ingresos por puerta y por hora ==='
EXPLAIN (ANALYZE, BUFFERS, COSTS OFF)
SELECT date_trunc('hour', s.scanned_at) AS hour, s.gate_id, count(*)::int AS entries
  FROM scans s WHERE s.event_id = (SELECT event_id FROM ctx) AND s.server_outcome IN ('entry', 'entry_after_revocation')
 GROUP BY 1, 2 ORDER BY 1;

\echo '=== 4) Barrido de reservas vencidas (índice parcial status=active) ==='
EXPLAIN (ANALYZE, BUFFERS, COSTS OFF)
SELECT id FROM reservations WHERE status = 'active' AND expires_at <= now() ORDER BY expires_at LIMIT 500 FOR UPDATE SKIP LOCKED;

\echo '=== 5) Disponibilidad de la cartelera (1 fila por zona + fase vigente por GiST) ==='
EXPLAIN (ANALYZE, BUFFERS, COSTS OFF)
SELECT z.id, GREATEST(z.capacity - z.sold - z.reserved, 0) AS available, cur.kind, cur.price_cents
  FROM zones z
  LEFT JOIN LATERAL (SELECT kind, price_cents FROM price_phases p WHERE p.zone_id = z.id AND tstzrange(p.starts_at, p.ends_at) @> now() LIMIT 1) cur ON true
 WHERE z.event_id = ANY (ARRAY(SELECT id FROM events WHERE status = 'published' LIMIT 20));
ROLLBACK;
