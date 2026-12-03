# Índices y EXPLAIN de las consultas más costosas

Todo lo de este documento se reproduce con un comando, sobre el stack de `docker compose up`:

```bash
docker compose exec -T db psql -U ticketing_owner -d ticketing -q -f - < docs/explain.sql
```

[`explain.sql`](explain.sql) abre una transacción y crea volumen sintético:

- un evento con **200.000 entradas** y 50.000 personas;
- **150.000 escaneos** repartidos en 6 puertas;
- 50.000 reservas históricas.

Después corre `EXPLAIN (ANALYZE, BUFFERS)` y hace `ROLLBACK`, así que la base queda intacta. La salida completa de la última corrida está en [`explain-output.txt`](explain-output.txt). Se corrió sobre PostgreSQL 16.10 con la configuración por defecto de la imagen (`work_mem` = 4 MB).

## Resumen

| # | Consulta | Dónde | Plan | Tiempo |
|---|---|---|---|---|
| 1a | Búsqueda de entradas por nombre o email, versión inicial | — | recorre las 200k entradas del evento y une cada una con `users` dos veces | **734 ms** |
| 1b | Búsqueda de entradas, versión actual | `AdminOpsService.searchTickets` | trigramas en `users` (11 personas), luego sus entradas por índice | **5,5 ms** |
| 2 | Listado de entradas, página N por cursor | `searchTickets` sin texto | Index Only Scan de `tickets_event_created_idx` | 0,14 ms |
| 3 | Reporte de accesos por puerta y hora | `AdminOpsService.accessReport` | Seq Scan + sort (el evento es casi toda la tabla) | 176 ms |
| 4 | Barrido de reservas vencidas | `PurchasesService.expireDue` | Index Scan del índice parcial `reservations_active_expiry_idx` | 0,05 ms |
| 5 | Disponibilidad de la cartelera | `EventsService` | lectura de contadores por zona, sin `count(*)` sobre entradas | 0,17 ms |

**La consulta más costosa era la 1a: la búsqueda de entradas del portal.** Por eso se cambió, como se explica abajo. Después del cambio, la más costosa es la 3, que es un reporte y está acotada por el tamaño del evento.

## 1. Búsqueda de entradas en el portal (la más costosa)

El portal permite buscar una entrada escribiendo parte del nombre o del email del dueño o del comprador. La búsqueda usa `ILIKE '%texto%'`. Un índice B-tree no sirve para un patrón que empieza con `%`.

### 1a. Antes: 734 ms, 1,8 millones de páginas leídas

```
Limit (actual time=727.470..734.070 rows=44 loops=1)
  Buffers: shared hit=1801462 read=343
  ->  Gather Merge
        ->  Nested Loop
              Join Filter: ((o.email ~~* '%masivo4242%') OR (o.full_name ~~* ...) OR (p.email ~~* ...) OR (p.full_name ~~* ...))
              Rows Removed by Join Filter: 66652        (por worker, x3)
              ->  Nested Loop
                    ->  Parallel Index Scan using tickets_event_created_idx on tickets t   rows=66667 loops=3
                    ->  Index Scan using users_pkey on users o                              loops=200000
              ->  Index Scan using users_pkey on users p                                    loops=200000
Execution Time: 734.189 ms
```

El filtro está sobre columnas de `users`, pero el plan arranca desde `tickets`. Postgres:

1. recorre las 200.000 entradas del evento;
2. hace 400.000 búsquedas en `users_pkey`, dos por entrada;
3. descarta 199.956 filas;
4. se queda con 44.

El costo crece con el tamaño del evento, no con el número de resultados.

### 1b. Ahora: 5,5 ms, 917 páginas

Hubo dos cambios.

**El índice.** La migración [`003_search_trgm.sql`](../backend/src/db/migrations/003_search_trgm.sql) agrega índices GIN de trigramas (`pg_trgm`) sobre `users.email` y `users.full_name`. Un índice de trigramas sí puede resolver `ILIKE '%texto%'`.

**La consulta.** Ahora empieza por las personas: busca primero quién coincide con el texto y después trae sus entradas por `tickets_owner_idx` y `tickets_purchaser_idx`. Une los dos resultados con `UNION` y no con `OR`. Con `OR` el planificador vuelve a recorrer todo el evento: ese intento intermedio quedó en 119 ms, con `Filter: (hashed SubPlan) OR (hashed SubPlan)` sobre las 200k filas.

```
Limit (actual time=4.494..4.507 rows=44 loops=1)
  Buffers: shared hit=800 read=117
  ->  Sort  (quicksort, 36kB: solo 44 filas)
        ->  Nested Loop ... (zones, users o, users p por PK sobre 44 filas)
              ->  HashAggregate (UNION)                         rows=44
                    CTE m
                      ->  Bitmap Heap Scan on users             rows=11
                            ->  BitmapOr
                                  ->  Bitmap Index Scan on users_email_trgm_idx
                                  ->  Bitmap Index Scan on users_full_name_trgm_idx
                    ->  Bitmap Index Scan on tickets_owner_idx       (11 loops)
                    ->  Bitmap Index Scan on tickets_purchaser_idx   (11 loops)
Execution Time: 5.498 ms
```

Ahora el costo crece con el número de personas que coinciden, no con el tamaño del evento.

Este cambio tiene tres límites conocidos:

- **Búsquedas muy genéricas.** Un texto como "gmail" coincide con muchas personas y la consulta se acerca al costo del plan 1a. El portal pagina de 50 en 50 y para un caso así un recorrido del evento es razonable.
- **Textos de menos de 3 caracteres.** No producen trigramas útiles y Postgres recorre `users`.
- **Comodines.** `%`, `_` y `\` del texto se escapan, así que se buscan literalmente. Está cubierto por una prueba e2e.

Si el texto es un UUID, la búsqueda va directo por `tickets_pkey`.

## 2. Paginación por cursor (keyset)

```
Index Only Scan using tickets_event_created_idx on tickets t
  Index Cond: ((event_id = $0) AND (ROW(created_at, id) < ROW(...)))
  Buffers: shared hit=55
Execution Time: 0.141 ms
```

El índice `tickets_event_created_idx (event_id, created_at DESC, id DESC)` tiene exactamente el orden del listado. La página N cuesta lo mismo que la página 1: lee 51 entradas del índice y para. Con `OFFSET`, la página 4.000 leería y descartaría 200.000 filas. Todas las listas de la API (`/events`, `/me/tickets`, incidentes, auditoría, entradas del portal) usan este esquema de cursor `(fecha, id)`.

## 3. Reporte de accesos (ahora la más costosa)

```
GroupAggregate (rows=42)
  ->  Sort  Sort Method: external merge  Disk: 5016kB
        ->  Seq Scan on scans s  rows=150346
              Filter: ((server_outcome = ANY ('{entry,entry_after_revocation}')) AND (event_id = $0))
Execution Time: 175.650 ms
```

El Seq Scan es la decisión correcta aquí: el evento sintético tiene el 100 % de los escaneos de la tabla. Con muchos eventos, Postgres usa `scans_event_scanned_idx (event_id, scanned_at)`. Se decidió no agregar más índices por estas razones:

- El reporte necesita todas las filas del evento, así que lo que domina el costo es agregar, no buscar.
- Lo pide un organizador desde el portal, no miles de usuarios.
- 176 ms para 150k ingresos es aceptable.
- Un índice extra en `scans` encarece cada subida de lotes del escáner, que es el camino caliente del día del evento.

Si el volumen creciera un orden de magnitud, el siguiente paso sería una tabla de agregados por hora, actualizada en la misma transacción que inserta cada escaneo. No sería un índice más.

El sort usa disco por el `work_mem` de 4 MB que trae Postgres por defecto. Con `SET work_mem = '16MB'` la sesión del reporte lo hace en memoria.

## 4. Barrido de reservas vencidas

```
Limit -> LockRows -> Index Scan using reservations_active_expiry_idx on reservations
  Index Cond: (expires_at <= now())
Execution Time: 0.050 ms
```

`reservations_active_expiry_idx` es un índice **parcial** (`WHERE status = 'active'`). Solo contiene las reservas vivas, normalmente decenas o cientos, aunque la tabla tenga millones de reservas pagadas o vencidas. El barrido corre cada 5 s, así que tiene que costar casi nada. `FOR UPDATE SKIP LOCKED` permite correr varias instancias del backend sin que se bloqueen entre sí.

## 5. Disponibilidad de la cartelera

```
Nested Loop Left Join (rows=9)
  ->  Seq Scan on zones z      Filter: (event_id = ANY ($0))
  ->  Limit -> Seq Scan on price_phases p  Filter: ((zone_id = z.id) AND (tstzrange(starts_at, ends_at) @> now()))
Execution Time: 0.171 ms
```

La disponibilidad **no** se calcula con `count(*)` sobre entradas o reservas: se lee de los contadores `sold` y `reserved` de la zona. Son los mismos contadores que protege el `UPDATE ... WHERE sold + reserved + n <= capacity`, así que cuestan O(número de zonas) aunque el evento tenga 200k entradas.

Con pocas filas, Postgres prefiere Seq Scan sobre `zones` y `price_phases`. Con volumen usa `zones_event_id_name_key` y el índice GiST de la restricción `price_phases_no_overlap (zone_id, tstzrange)`. Ese índice existe para impedir fases solapadas y además sirve para encontrar la fase vigente.

## Inventario de índices y por qué existe cada uno

Las claves primarias y las restricciones `UNIQUE` no se listan, salvo cuando cumplen una regla de negocio.

| Índice | Tipo | Consulta o regla que lo usa |
|---|---|---|
| `zones.zone_capacity_not_exceeded` | CHECK | **Invariante 1.** Red de seguridad: `sold + reserved <= capacity` aunque una consulta futura se equivoque |
| `payments_one_charge_per_reservation` | único parcial (`status <> 'failed'`) | **Invariante 2.** Como mucho un cobro exitoso o en curso por reserva |
| `idempotency_keys` PK `(user_id, scope, key)` | único | **Invariante 2.** Una clave de idempotencia se ejecuta una sola vez |
| `scans` PK `(id)` con id generado en el dispositivo | único | **Invariante 4.** Reintentos de sincronización sin duplicar escaneos |
| `refunds_one_per_ticket` | único parcial | Nunca dos reembolsos de la misma entrada |
| `ticket_transfers_one_pending` | único parcial | Como mucho una transferencia pendiente por entrada |
| `incidents_one_open_desync_per_device` | único parcial | El monitor no abre incidentes de desincronización duplicados |
| `price_phases_no_overlap` | EXCLUDE GiST | Fases sin solaparse; también encuentra la fase vigente (`@> now()`) |
| `events_published_start_idx` | parcial `(starts_at, id)` | Cartelera pública ordenada y paginada, solo eventos publicados |
| `events_organizer_idx` | B-tree | "Mis eventos" del organizador |
| `events_external_ref_uq` | único parcial | Seed idempotente: identifica eventos del dataset |
| `reservations_active_expiry_idx` | parcial | Barrido de vencidas (consulta 4) |
| `reservations_active_zone_idx` | parcial | Cuando la zona parece agotada, comprobar si hay reservas vencidas que liberar |
| `reservations_user_idx` | `(user_id, created_at DESC)` | Historial de compras |
| `reservations_event_created_idx` | `(event_id, created_at)` | Reporte de ventas del portal |
| `payments_user_idx` | `(user_id, created_at DESC)` | Historial de pagos |
| `idempotency_keys_created_idx` | B-tree | Limpieza de claves viejas |
| `tickets_event_created_idx` | `(event_id, created_at DESC, id DESC)` | Listado de entradas por cursor (consulta 2) |
| `tickets_event_status_idx` | `(event_id, status)` | Manifiesto del escáner y conteos de dentro/emitidas |
| `tickets_owner_idx` | `(owner_id, created_at DESC)` | Billetera "mis entradas" y búsqueda (consulta 1b) |
| `tickets_purchaser_idx` | B-tree | Reembolso por el comprador y búsqueda (consulta 1b) |
| `users_email_trgm_idx`, `users_full_name_trgm_idx` | GIN trigramas | Búsqueda `ILIKE '%texto%'` (consulta 1b) |
| `ticket_transfers_to_email_idx` | parcial pendientes | Bandeja "transferencias recibidas" |
| `ticket_transfers_from_idx` | `(from_user_id, created_at DESC)` | "Transferencias enviadas" |
| `revocations_event_seq_idx` | `(event_id, seq)` | Feed incremental de revocaciones del escáner: "dame todo después de seq N" |
| `scans_event_scanned_idx` | `(event_id, scanned_at)` | Reportes de acceso por evento |
| `scans_ticket_idx` | parcial | Detectar doble ingreso al sincronizar: escaneos previos de la misma entrada |
| `scans_device_idx` | `(device_id, received_at DESC)` | Estado por dispositivo y monitor de desincronización |
| `shifts_event_idx` | `(event_id, started_at DESC)` | Turnos y dispositivos activos del evento |
| `incidents_event_created_idx` | `(event_id, created_at DESC, id DESC)` | Lista de incidentes del portal por cursor |
| `audit_log_event_idx` | `(event_id, id DESC)` | Auditoría por evento |
| `sessions_user_idx`, `refresh_tokens_session_idx` | B-tree | Revocar todas las sesiones o tokens al detectar reuso de refresh token |
| `event_staff_user_idx` | B-tree | "Eventos asignados" del staff en el escáner |
