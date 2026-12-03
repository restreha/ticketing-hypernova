# Ticketing de Eventos y Control de Acceso

Prueba técnica de Hypernova Labs. El proyecto tiene cuatro piezas:

- una app móvil (React Native + Expo) para asistentes y para el staff de puertas;
- un backend NestJS sobre PostgreSQL;
- un portal web de administración;
- una prueba de carga reproducible.

Incluye los tres bonus: **lista de espera**, **panel de accesos en vivo** (Server-Sent Events) y **pruebas e2e de la app con Maestro**, además del análisis de dependencias en la CI.

> **Video de demostración:** _(enlace pendiente)_
>
> **Dataset:** `data/datos-prueba-ticketing.json` es el archivo oficial entregado con la prueba, sin modificar. Se importa solo al arrancar; ver [Datos de prueba](#datos-de-prueba).

## Contenido

1. [Arranque rápido](#arranque-rápido)
2. [Credenciales de prueba](#credenciales-de-prueba)
3. [Datos de prueba](#datos-de-prueba)
4. [Arquitectura](#arquitectura)
5. [Los cuatro invariantes y cómo se garantizan](#los-cuatro-invariantes-y-cómo-se-garantizan)
6. [Reglas de negocio](#reglas-de-negocio)
7. [API](#api)
8. [Disponibilidad, caché y consistencia](#disponibilidad-caché-y-consistencia)
9. [Base de datos: índices y EXPLAIN](#base-de-datos-índices-y-explain)
10. [Prueba de carga](#prueba-de-carga)
11. [Pruebas automatizadas](#pruebas-automatizadas)
12. [App móvil](#app-móvil)
13. [Portal web](#portal-web)
14. [Variables de entorno](#variables-de-entorno)
15. [Seguridad](#seguridad)
16. [Observabilidad](#observabilidad)
17. [Decisiones y lo que quedó fuera](#decisiones-y-lo-que-quedó-fuera)

## Arranque rápido

Requisito: Docker con Compose v2.

```bash
git clone <este-repo> ticketing && cd ticketing
docker compose up
```

Eso es todo: no hay `.env` que copiar ni pasos manuales. Al arrancar, compose hace esto en orden:

1. `init-secrets` genera las contraseñas de la base de datos, el secreto JWT y la clave Ed25519 del emisor en un volumen de Docker. Solo las genera la primera vez; ver [Seguridad](#seguridad).
2. `db` (PostgreSQL 16) arranca con la contraseña generada.
3. `backend` aplica las migraciones versionadas (`backend/src/db/migrations/*.sql`) y carga el dataset. Las dos cosas son idempotentes: reiniciar no duplica nada.
4. `portal` (nginx) sirve el portal y hace de proxy de `/api` hacia el backend.

| Servicio | URL |
|---|---|
| Portal de administración | http://localhost:8080 |
| API | http://localhost:3000/api/v1 |
| Liveness / readiness | http://localhost:3000/health · http://localhost:3000/ready |
| PostgreSQL (opcional, para inspección) | `localhost:5433`; la contraseña está en el volumen de secretos |

Los puertos se cambian con `PORTAL_PORT`, `BACKEND_PORT` y `DB_PORT`. Para borrar todo, incluidos los secretos generados: `docker compose down -v`.

La app móvil se ejecuta aparte con Expo; ver [App móvil](#app-móvil).

## Credenciales de prueba

Todas vienen del dataset oficial.

| Rol | Email | Contraseña | Para qué |
|---|---|---|---|
| admin | `admin@ticketing.test` | `Admin2026!` | Portal; ve todos los eventos |
| organizador | `org.istmo@ticketing.test` | `Organizador2026!` | Producciones Istmo: E1, E4 (Rock en el Casco), E7 |
| organizador | `org.canal@ticketing.test` | `Organizador2026!` | Canal Live: E2, E5, E8 |
| organizador | `org.pacifico@ticketing.test` | `Organizador2026!` | Pacífico Eventos: E3, E6, E9 |
| staff | `staff1@ticketing.test` … `staff12@ticketing.test` | `Staff2026!` | App, modo escáner. `staff1` y `staff4` están asignados a E4 |
| asistente | `asistente1@correo.test` … `asistente600@correo.test` | `Asistente2026!` | App. Ver los casos borde abajo |

Estas contraseñas son datos de prueba públicos, no secretos del sistema.

## Datos de prueba

El backend importa `data/datos-prueba-ticketing.json` en el primer arranque ([`backend/src/seed/seed.ts`](backend/src/seed/seed.ts)):

- 616 usuarios, 9 eventos, 19 zonas, 57 fases de precio, 28 puertas;
- 1.849 compras, 3.899 entradas, 176 transferencias, 1.762 ingresos y 320 reservas vencidas.

**Es idempotente.** Corre en una sola transacción con advisory lock y queda registrada en `seed_imports`. Reiniciar no duplica nada, y si algo falla a la mitad no queda nada a medias. Al terminar compara lo importado con `meta.conteos` y aborta si no coincide.

**Ids.** El dataset usa enteros que se repiten entre listas: el asistente 101 no es el admin 101. Cada registro recibe un UUID determinista derivado de su tipo y su id. El id de cada entrada queda además en `tickets.external_ref`, así que en el portal se busca como `#5`.

**Fechas.** El dataset describe el mundo visto desde `meta.referencia_temporal` (2026-09-01). Al importar, todas las fechas se corren la misma cantidad de **días enteros**: los que hay entre esa referencia y el día en que se corre. Así el escenario es el mismo cualquier día que se evalúe:

- E1 a E3 finalizados;
- E4 a E7 en venta, con la zona General de E4 con exactamente 50 cupos;
- E8 y E9 todavía sin abrir la venta.

Se conservan el orden, las duraciones y la hora del día. El corrimiento aplicado queda en `seed_imports.time_shift`, y `SEED_TIME_SHIFT=none` lo desactiva.

**Estados.** `pagada` y `transferida` pasan a `valid`, `usada` a `used` y `reembolsada` a `refunded`. Una entrada transferida queda con `version = 2` y su revocación `superseded`, así que el código del dueño anterior ya no sirve. El estado del evento (finalizado, en venta, próximo) no se guarda: se calcula con las fechas y las fases, y la API lo devuelve como `salesState`.

**Disponibilidad.** El dataset no la trae; se calcula como aforo menos entradas no reembolsadas, igual que indica `meta.nota`.

**Casos borde de `meta.casos_borde`.** Cada uno tiene una prueba en `backend/test/e2e/dataset.e2e.ts`.

| Caso | Dónde verlo | Resultado |
|---|---|---|
| Zona con las últimas 50 (E4 "Rock en el Casco", General, 500 de aforo) | Cartelera de la app y portal; `TARGET=seed` en k6 | 200 compradores concurrentes = exactamente 50 vendidas |
| Entrada usada #5 (E1, de `asistente464@correo.test`) | Portal, E1 > Entradas, buscar `#5` | Reembolsar o transferir = `409 TICKET_ALREADY_USED` |
| Transferencia pendiente #176 (de `asistente12` a `asistente1`, E6) | App con `asistente1@correo.test` > Transferencias | Al aceptarla la entrada pasa a versión 2 y el código anterior queda revocado |
| Límite por cuenta alcanzado (`asistente77@correo.test`, E5, límite 4) | App, reservar en "Stand-up Doble Funcion" | `409 TICKET_LIMIT_REACHED` |
| Evento de otro organizador (`org.istmo` y E5) | Portal con `org.istmo@ticketing.test` | E5 no aparece; por URL o API responde 404 |

**Staff por organizador.** En el dataset cada staff pertenece a un organizador (`staff.organizador_id`). Un organizador solo ve y asigna su propio staff. Asignar staff de otro responde `422 STAFF_OTHER_ORGANIZER`.

**Cuentas inactivas.** `activo: false` impide iniciar sesión y corta las sesiones abiertas en el siguiente request.

## Arquitectura

```
┌──────────────────────┐      ┌──────────────────────┐
│  App Expo (asistente)│      │  App Expo (staff)    │
│  billetera offline   │      │  escáner offline     │
│  clave Ed25519 propia│      │  SQLite + motor      │
└─────────┬────────────┘      └─────────┬────────────┘
          │ HTTPS /api/v1               │ sync de lotes + feed de revocaciones
          ▼                             ▼
┌──────────────────────────────────────────────────────┐      ┌─────────────────────┐
│ Backend NestJS 11 (un proceso, stateless salvo        │◀─────│ Portal React (nginx)│
│ rate limit y micro-caché)                             │ /api │ :8080               │
│  auth · eventos · compras · entradas · escáner ·      │      └─────────────────────┘
│  admin · job de expiración y lista de espera ·        │
│  monitor de incidentes · stream SSE de accesos        │
└─────────────────────────┬────────────────────────────┘
                          │ SQL (pg), transacciones cortas
                          │ + LISTEN access_events (panel en vivo)
                          ▼
                 ┌──────────────────┐
                 │ PostgreSQL 16    │  fuente de verdad: aforo, pagos,
                 │                  │  entradas, escaneos, auditoría
                 └──────────────────┘
```

| Carpeta | Contenido |
|---|---|
| `backend/` | API NestJS. Usa SQL directo con `pg`, sin ORM. |
| `portal/` | React 19 + Vite, servido por nginx. |
| `mobile/` | Expo SDK 58 + expo-router. Una sola app con modo asistente y modo staff. |
| `shared/` | `ticket-token.ts` (formato y verificación del código) y `scanner-engine.ts` (motor de decisión del escáner). Es el mismo código en el backend, en las pruebas y en el teléfono. `scripts/sync-shared.mjs` lo copia y una prueba falla si las copias divergen. |
| `loadtest/` | Script k6 y resultados. |
| `data/` | Dataset de prueba. |
| `infra/` | Generación de secretos para compose. |
| `docs/` | EXPLAIN y decisiones. |

### Por qué este stack

- **NestJS 11 y no 12.** Nest 12 y `@nestjs/jwt` 12 se publican solo como ESM, y Jest con ts-jest no los carga sin configuración experimental. Nest 11 es la línea LTS y está soportada.
- **SQL directo en vez de ORM.** Los invariantes dependen de sentencias concretas: `UPDATE ... WHERE` condicional, `ON CONFLICT DO NOTHING`, `FOR UPDATE SKIP LOCKED`, índices parciales únicos y SAVEPOINT. Escritas a mano se ven en la revisión y no dependen de lo que genere un ORM.
- **PostgreSQL como única pieza con estado.** Aforo, idempotencia, revocaciones y escaneos viven en la misma base y se cambian en la misma transacción. No hay Redis; ver [Decisiones](#decisiones-y-lo-que-quedó-fuera).
- **Ed25519 con `@noble/curves`.** Es JavaScript puro, así que funciona igual en Node y en Hermes sin módulos nativos. Verifica en unos 1,6 ms. tweetnacl tardaba unos 20 ms por verificación.

## Los cuatro invariantes y cómo se garantizan

### 1. Nunca vender por encima del aforo

**Mecanismo:** un `UPDATE` condicional atómico sobre la fila de la zona ([`purchases.service.ts`](backend/src/purchases/purchases.service.ts), `reserveInTx`):

```sql
UPDATE zones SET reserved = reserved + $n
 WHERE id = $zona AND sold + reserved + $n <= capacity
```

- PostgreSQL bloquea la fila. Con READ COMMITTED, cada transacción que esperaba **re-evalúa el `WHERE`** contra la versión confirmada. Si ya no cabe, afecta 0 filas y la API responde `409 SOLD_OUT`. No existe un "leo y luego inserto" con ventana de carrera.
- **Segunda barrera:** `CHECK (sold + reserved <= capacity)` (`zone_capacity_not_exceeded`). Aunque un cambio futuro introdujera un bug, la base rechaza la escritura, y ese error también se traduce a `409 SOLD_OUT`.
- El **límite por cuenta y evento** usa el mismo patrón sobre `user_event_counters`, en la misma transacción.
- Antes del `UPDATE` hay una lectura sin bloqueo que responde 409 si la zona ya se ve agotada. Es solo un atajo de rendimiento, no la garantía: evita que miles de compradores hagan cola por el bloqueo de una zona agotada. Quien decide siempre es el `UPDATE`.
- **Orden de bloqueos fijo:** reserva → zona → contador, igual al reservar, pagar, expirar y reembolsar. Así no hay deadlocks.

**Prueba:** `concurrency.e2e.ts` lanza 200 compradores contra las últimas 50 entradas y comprueba exactamente 50 vendidas, 150 respuestas `SOLD_OUT` y contadores coherentes. La [prueba de carga](#prueba-de-carga) repite lo mismo por HTTP real con k6.

### 2. Cobrar exactamente una vez

**Flujo:** reserva (retiene cupo 10 min) → pago simulado → emisión de entradas, todo en una transacción.

**Idempotencia, estilo Stripe** ([`idempotency.service.ts`](backend/src/common/idempotency.service.ts)):

- `POST /reservations`, `POST /reservations/:id/pay` y `POST /tickets/:id/refund` exigen el header `Idempotency-Key`.
- La clave se reclama con `INSERT ... ON CONFLICT DO NOTHING` **dentro de la misma transacción** que la operación de negocio.
- **Doble toque:** el segundo request queda bloqueado por el índice único hasta que el primero confirma, y entonces devuelve la misma respuesta con el header `Idempotent-Replayed: true`.
- **Fallo a medias:** si la operación falla, el `ROLLBACK` se lleva también la clave, así que el reintento ejecuta de nuevo. Nunca queda una clave sin resultado.
- **Misma clave, otro cuerpo:** `422 IDEMPOTENCY_KEY_REUSED`.
- Las claves se purgan después de 24 h (`IDEMPOTENCY_TTL_HOURS`).

**Barrera en la base:** índice único parcial `payments_one_charge_per_reservation ON payments (reservation_id) WHERE status <> 'failed'`. Aunque se perdiera la clave, por ejemplo porque se purgó, un segundo cobro exitoso de la misma reserva es imposible. Un pago con otra clave sobre una reserva ya pagada responde `409 ALREADY_PAID`.

**Precio:** lo decide el servidor al reservar, según la fase vigente. Se guarda como `unit_price_cents` y `total_cents` (enteros, centavos). El cliente nunca envía montos.

**La app** genera la clave al abrir el checkout y reutiliza la misma en cada reintento de esa operación. Un timeout seguido de un reintento no cobra dos veces.

**Política de pago tardío** (el pago llega después de que venció la reserva):

| Situación | Qué pasa | Respuesta |
|---|---|---|
| La reserva venció, pero el job todavía no la liberó | El cupo sigue retenido, así que se emite | `201`, `outcome: issued_late` |
| El job ya la liberó y **hay** cupo | Se vuelve a tomar cupo con el mismo `UPDATE` atómico (bajo un SAVEPOINT) y se emite | `201`, `outcome: issued_late` |
| Ya no hay cupo, o se superaría el límite por cuenta | Se cobra y se **reembolsa en el acto**: `payment.status = refunded`, `outcome = refunded_late` | `409 RESERVATION_EXPIRED_REFUNDED` con el id del pago y del reembolso |

Se cobra antes de reembolsar a propósito. En una pasarela real el cargo puede haberse capturado ya cuando llega la confirmación tardía. Modelarlo así deja el rastro contable completo (cobro + reembolso) en lugar de "no pasó nada". La app muestra "Pago tardío sin cupo: reembolso automático".

**Mecanismo de expiración de reservas:**

- Un job en el backend ([`expiry.worker.ts`](backend/src/purchases/expiry.worker.ts)) corre cada 5 s.
- Libera las reservas vencidas en lotes de 500, con `FOR UPDATE SKIP LOCKED`. Varias instancias pueden correrlo sin pisarse, y una reserva que un pago tiene bloqueada se salta: la resuelve ese pago.
- **Si el proceso se reinicia, no se pierde nada:** el estado está en `reservations.expires_at` y el job corre apenas arranca.
- Mientras el job no corre, el error es conservador: las reservas vencidas siguen contando como reservadas, así que se vende de menos, nunca de más.
- Si una zona parece agotada pero tiene reservas vencidas, `reserve()` las libera en el momento y reintenta una vez.

### 3. Entradas no falsificables ni copiables

**Código:** `TK1.<cert>.<sig>.<t>.<hsig>`, dentro de un QR ([`shared/ticket-token.ts`](shared/ticket-token.ts)).

```
cert = base64url(JSON { kid, tid, ver, eid, zid, hpk, iat })    ← firmado por el SERVIDOR (Ed25519)
sig  = firma del emisor sobre cert
t    = inicio de la ventana de 10 s actual (segundos unix)
hsig = firma del TELÉFONO sobre "cert.t" con la clave privada cuya pública es hpk
```

- **No falsificable.** Sin la clave privada del emisor no se puede crear un `cert` válido. El escáner verifica la firma con las claves públicas que descargó al iniciar el turno. Verificar es offline y no necesita ningún secreto.
- **Rotativo.** El QR cambia cada 10 s. El escáner rechaza sellos de más de 30 s (`CODE_MAX_AGE_SEC`) y tolera 15 s de reloj adelantado. Una **captura de pantalla** deja de servir en segundos.
- **No copiable.** La firma del sello la hace el teléfono con una clave Ed25519 que **genera el propio dispositivo** y guarda en el almacén seguro del sistema (`expo-secure-store`, `WHEN_UNLOCKED_THIS_DEVICE_ONLY`; no viaja en backups). El servidor solo conoce la pública (`hpk`). Quien copie el `cert` no puede producir sellos nuevos.
- **La transferencia invalida el código anterior.** Al aceptar una transferencia, la entrada sube de `version` y se borra la clave del titular anterior. Además se publica una revocación `superseded` con `min_version`. Cualquier escáner que sincronice rechaza la versión vieja. Ligar la entrada a otro teléfono (reinstalar la app, cambiar de equipo) hace lo mismo.
- **Sin claves privadas en el repo.** La clave del emisor la genera `init-secrets` en el primer arranque. El backend acepta claves anteriores (`TICKET_PREVIOUS_PUBLIC_KEYS`) para poder rotarla. `kid` identifica qué clave firmó cada certificado.

### 4. Una entrada entra una sola vez

**En el dispositivo, sin red** ([`shared/scanner-engine.ts`](shared/scanner-engine.ts) y [`mobile/src/lib/scanner-store.ts`](mobile/src/lib/scanner-store.ts)):

- Al iniciar el turno, el escáner descarga el manifiesto del evento (zonas, puertas, claves públicas) y el feed de revocaciones. Lo guarda en SQLite.
- Por cada lectura, el motor evalúa en este orden: firma y vigencia del sello → evento correcto → revocada o versión superada → **ya usada en este dispositivo** → zona permitida en esta puerta → válida.
- Cada escaneo se guarda en SQLite con un **UUID generado en el dispositivo** y queda pendiente de subir. Lo que ya entró se recuerda localmente, así que un segundo intento en la misma puerta da `YA USADA`, con o sin red.
- Funciona en modo avión y sobrevive a cerrar la app: el turno se restaura desde SQLite.

**Al sincronizar** (`POST /scanner/scans/batch`, automático cada 15 s y al recuperar red, o manual):

- `INSERT ... ON CONFLICT (id) DO NOTHING` sobre el id del dispositivo. Reenviar un lote, por ejemplo tras perder la respuesta, no duplica nada y devuelve el mismo resultado.
- Los escaneos del lote se procesan ordenados por (entrada, hora), con el bloqueo de cada entrada. Dos puertas que suben a la vez no se bloquean mutuamente.
- **Dos puertas offline aceptaron la misma entrada:** la primera que llega al servidor se registra como `entry` y marca la entrada como usada. La segunda se registra como `duplicate_entry` y crea un **incidente `double_entry` (alta severidad)** con las dos puertas, dispositivos y horas. El incidente aparece en el portal. El escaneo no se descarta: queda la evidencia.
- **Entrada aceptada offline que ya estaba revocada** (reembolsada, anulada o transferida, y el escáner no había sincronizado): se registra como `entry_after_revocation` y crea un incidente.
- La respuesta del lote trae el feed de revocaciones desde el último `seq` que conocía el dispositivo, así que **sube y baja en un solo viaje**.

**Revocaciones:** tabla `revocations` con un `seq` creciente por evento. Tiene tres tipos:

- `revoked`: reembolso o anulación;
- `superseded`: transferencia o cambio de teléfono, con `min_version`;
- `used`: entrada usada en otra puerta, para que las demás puertas la rechacen localmente después de sincronizar.

El escáner pide `GET /scanner/events/:id/revocations?since=<seq>` y aplica lo nuevo.

**Monitor de incidentes:** cada 30 s revisa dos cosas:

- dispositivos con pendientes sin sincronizar por más de 10 min (`scanner_desync`);
- picos de compra anómalos (`purchase_spike`).

**Pruebas:**

- `offline-doors.e2e.ts` usa el **mismo `ScannerEngine` que corre en el teléfono**. Simula dos puertas sin red que aceptan la misma entrada, las sincroniza y verifica el incidente.
- También cubre la captura de pantalla vieja, la revocación por transferencia y reembolso, la zona equivocada, el reenvío del mismo lote y el rendimiento: menos de 20 ms por escaneo con 20k revocaciones y 10k entradas admitidas en memoria.

## Reglas de negocio

| Regla | Implementación |
|---|---|
| **Fases de precio** (`presale`, `general`, `box_office`) | Por zona. Una restricción `EXCLUDE USING gist` impide que se solapen. El precio sale de la fase vigente al reservar. Sin fase vigente: `409 SALES_CLOSED` |
| **Límite por cuenta y evento** | `events.max_tickets_per_user`, con contador atómico. Las transferencias recibidas no cuentan para el límite de compra |
| **Plazo de reembolso** | `events.refund_deadline` (siempre ≤ inicio del evento). El asistente solo puede pedir reembolso hasta ese momento; luego recibe `409 REFUND_WINDOW_CLOSED`. El organizador puede reembolsar fuera de plazo desde el portal, con motivo obligatorio y registro en auditoría |
| **Sin reembolso después de usada** | `409 TICKET_ALREADY_USED`, también desde el portal |
| **El reembolso devuelve cupo** | En la misma transacción: `sold - 1`, el contador por cuenta baja, se cancela la transferencia pendiente y se publica una revocación |
| **Quién reembolsa** | El asistente solo si es a la vez el comprador y el dueño actual. Una entrada transferida no la reembolsa ni quien la recibió (`409 NOT_PURCHASER`: el dinero volvería a otra persona) ni quien la compró (ya no es suya). En ese caso solo el organizador, desde el portal |
| **Transferencias** | Solo el dueño puede transferir. No se transfiere una entrada usada, reembolsada o anulada, ni a uno mismo. Hay como mucho una transferencia pendiente por entrada (índice único parcial). El emisor puede cancelarla mientras esté pendiente. El destinatario la acepta con la cuenta del email indicado; si no tiene cuenta, la ve al registrarse |
| **Cierre de transferencias** | Crear o aceptar una transferencia se cierra al iniciar el evento (`409 TRANSFERS_CLOSED`). Con las puertas abiertas, un escáner sin red puede no tener la revocación del código anterior |
| **Anular** (portal) | Igual que un reembolso pero sin dinero, por ejemplo una entrada de cortesía o un fraude. Siempre con motivo |
| **Lista de espera** (bonus) | Si una zona en venta no tiene cupo para la cantidad pedida, el asistente se une a la cola (`POST /zones/:id/waitlist`). Mientras haya cola, una compra directa en esa zona responde `409 SOLD_OUT` con `details.waitlist`: el cupo que se libera es de quien llegó primero. El job que expira reservas, cada 5 s, ofrece el cupo liberado (vencimiento, cancelación, reembolso o anulación) a la cabeza de la cola, **en orden estricto**. Le crea una reserva normal con el mismo `UPDATE` condicional del invariante 1, y la persona la paga desde la app antes de que venza. Si no paga, el cupo pasa al siguiente. Quien ya llegó a su límite por cuenta se salta con el motivo a la vista. Un advisory lock por zona impide que dos instancias ofrezcan el mismo cupo |
| **Aforo editable** | El organizador puede subir o bajar el aforo, pero nunca por debajo de vendidas + reservadas (`409 CAPACITY_BELOW_SOLD`) |

## API

Base: `/api/v1`. Autenticación: `Authorization: Bearer <access token>`.

**Formato de error.** Siempre es el mismo:

```json
{ "error": { "code": "SOLD_OUT", "message": "No queda cupo en la zona", "details": { } }, "requestId": "6f0c..." }
```

| HTTP | Códigos principales |
|---|---|
| 400 | `VALIDATION_FAILED`, `IDEMPOTENCY_KEY_REQUIRED`, `INVALID_CURSOR`, `INVALID_ID`, `SELF_TRANSFER`, `INVALID_PUBLIC_KEY` |
| 401 | `UNAUTHORIZED` (credenciales inválidas, token vencido, sesión cerrada o refresh token reusado) |
| 403 | `FORBIDDEN` (rol insuficiente) |
| 404 | `NOT_FOUND`. También para recursos de otro organizador: no se revela que existen |
| 409 | `SOLD_OUT`, `SEATS_AVAILABLE`, `ALREADY_WAITING`, `WAITLIST_NOT_WAITING`, `TICKET_LIMIT_REACHED`, `SALES_CLOSED`, `EVENT_CLOSED`, `ALREADY_PAID`, `RESERVATION_CANCELLED`, `RESERVATION_EXPIRED_REFUNDED`, `REFUND_WINDOW_CLOSED`, `TICKET_ALREADY_USED`, `TICKET_REFUNDED`, `TICKET_VOIDED`, `TRANSFER_PENDING`, `TRANSFERS_CLOSED`, `TRANSFER_NOT_PENDING`, `TRANSFER_STALE`, `NOT_PURCHASER`, `CAPACITY_BELOW_SOLD`, `EMAIL_TAKEN`, `DUPLICATE` |
| 402 | `PAYMENT_DECLINED`, con `details.reason` = `card_declined` o `insufficient_funds` (pasarela simulada: `paymentToken` = `tok_declined` / `tok_insufficient_funds`; cualquier otro valor o ninguno se aprueba). La reserva sigue activa y se puede reintentar |
| 422 | `IDEMPOTENCY_KEY_REUSED`, `OVERLAPPING_PHASES`, `INVALID_PHASE`, `UNKNOWN_ZONE`, `NOT_STAFF`, `CONSTRAINT_VIOLATION` |
| 429 | `RATE_LIMITED`, con el header `Retry-After` |

**Paginación por cursor** en todos los listados: `?limit=…&cursor=…`. La respuesta es `{ items, nextCursor }`. El cursor es `(fecha, id)` opaco; ver [EXPLAIN, consulta 2](docs/EXPLAIN.md#2-paginación-por-cursor-keyset).

### Públicos

| Método | Ruta | |
|---|---|---|
| GET | `/health` | Liveness: el proceso responde. Va fuera de `/api/v1` |
| GET | `/ready` | Readiness: hay conexión a la base y están aplicadas todas las migraciones esperadas |
| GET | `/events` | Cartelera: eventos publicados con zonas, disponibilidad y fase vigente |
| GET | `/events/:id` | Detalle del evento |
| GET | `/scanner/keys` | Claves públicas del emisor |

### Autenticación

| Método | Ruta | Límite | |
|---|---|---|---|
| POST | `/auth/register` | 10/min por IP+email | Crea una cuenta de asistente y devuelve tokens |
| POST | `/auth/login` | 10/min por IP+email | Access token JWT de 15 min + refresh token opaco de 30 días |
| POST | `/auth/refresh` | 600/min por IP | **Rotación:** cada refresh token sirve una sola vez. Reusar uno ya rotado revoca la sesión completa, porque indica robo |
| POST | `/auth/logout` | | Revoca la sesión. El access token deja de servir **de inmediato**, porque cada request verifica que la sesión siga activa |
| GET | `/auth/me` | | |

### Asistente

| Método | Ruta | |
|---|---|---|
| POST | `/reservations` | `{zoneId, quantity}` + `Idempotency-Key`. Límite: 30/min por usuario. Devuelve la reserva con `expiresAt` |
| GET | `/reservations/:id` | Estado y tiempo restante |
| POST | `/reservations/:id/pay` | `{paymentToken?}` + `Idempotency-Key`. Devuelve el pago y las entradas emitidas |
| POST | `/reservations/:id/cancel` | Libera el cupo. Es idempotente |
| GET | `/me/purchases` | Historial de compras con su estado de pago y reembolso |
| GET | `/me/tickets` | Billetera: entradas propias y transferidas |
| POST | `/tickets/:id/credential` | `{publicKey}` del teléfono. Devuelve el certificado firmado |
| POST | `/tickets/:id/transfers` | `{toEmail}` |
| GET | `/me/transfers/incoming`, `/me/transfers/outgoing` | |
| POST | `/transfers/:id/accept`, `/transfers/:id/cancel` | |
| POST | `/tickets/:id/refund` | `Idempotency-Key`. Solo el comprador y dentro del plazo |
| POST | `/zones/:zoneId/waitlist` | `{quantity}`. Unirse a la lista de espera de una zona agotada. `409 SEATS_AVAILABLE` si hay cupo para reservar directamente |
| GET | `/me/waitlist` | Posición en cada cola y, si se liberó cupo, la reserva ofrecida con su vencimiento |
| POST | `/waitlist/:id/leave` | Salir de la cola |

### Escáner (staff u organizador asignado al evento)

| Método | Ruta | |
|---|---|---|
| POST | `/scanner/devices` | Registra el teléfono |
| GET | `/scanner/events` | Eventos asignados |
| GET | `/scanner/events/:id/manifest` | Zonas, puertas, claves y parámetros del código |
| POST | `/scanner/shifts`, `/scanner/shifts/:id/end` | Abrir y cerrar turno en una puerta |
| GET | `/scanner/events/:id/revocations?since=&limit=` | Feed incremental |
| POST | `/scanner/scans/batch` | Hasta 2.000 escaneos por lote. Devuelve el resultado por escaneo, los incidentes creados y las revocaciones nuevas |

### Portal (organizador sobre sus eventos; admin sobre todos)

| Método | Ruta | |
|---|---|---|
| GET, POST | `/admin/events` | Listar y crear, con zonas, fases y puertas en una sola llamada |
| GET, PATCH | `/admin/events/:id` | |
| POST | `/admin/events/:id/zones` · PATCH `/admin/zones/:zoneId` | |
| POST | `/admin/zones/:zoneId/phases` · DELETE `/admin/phases/:phaseId` | |
| POST | `/admin/events/:id/gates` | Puerta con las zonas que admite |
| POST, DELETE | `/admin/events/:id/staff[/:userId]` · GET `/admin/staff-users` | Asignar staff |
| POST | `/admin/users` | Crear cuentas de staff u organizador. Solo admin |
| GET | `/admin/events/:id/sales` | Ventas por zona y fase, ingresos e ingresos netos de reembolsos |
| GET | `/admin/events/:id/tickets?q=&status=` | Búsqueda por nombre, email o id |
| POST | `/admin/tickets/:id/refund`, `/admin/tickets/:id/void` | `{reason}` obligatorio |
| GET | `/admin/events/:id/access` | Ingresos por puerta y por hora, dentro/emitidas, estado de cada dispositivo |
| GET | `/admin/events/:id/access/live` | **Server-Sent Events.** `snapshot` (el reporte anterior) al conectar y como mucho 1 vez por segundo; `scan` por cada escaneo confirmado; `ping` cada 15 s. Se cierra a los 10 min y el portal reconecta |
| GET | `/admin/incidents?eventId=&kind=&open=` · POST `/admin/incidents/:id/resolve` | |
| GET | `/admin/audit?eventId=` | Registro de auditoría inmutable |

Un organizador que pide un evento ajeno recibe **404**, no 403, para no revelar que existe. Está cubierto en `auth-security.e2e.ts` para cada ruta de escritura.

## Disponibilidad, caché y consistencia

**Lo que ve el comprador en la cartelera es una lectura aproximada. La única decisión que vale es el `UPDATE` condicional al reservar.**

- La disponibilidad sale de los contadores `capacity - sold - reserved` de la zona. **No** se calcula con `count(*)` sobre entradas, así que el costo es O(zonas) aunque el evento tenga 200k entradas.
- `GET /events` y `GET /events/:id` pasan por una **micro-caché en memoria de 1 s** (`AVAILABILITY_CACHE_MS`) con *single-flight*: si llegan 5.000 requests en el mismo segundo, se hace una sola consulta. También se envía `Cache-Control: public, max-age=1`, así que un CDN delante podría absorber el pico.
- **Consecuencia aceptada:** la cartelera puede mostrar "3 disponibles" hasta 1 s después de que se agotaron. Comprar en ese momento da `409 SOLD_OUT` y la app lo explica y refresca. Nunca hay sobreventa, porque la caché no participa en la decisión.
- Las escrituras (reservar, pagar, reembolsar) y todo lo del portal leen siempre de la base, sin caché.
- Con varias instancias del backend, cada una tendría su caché de 1 s. Eso no cambia la garantía.

## Base de datos: índices y EXPLAIN

- **Migraciones** versionadas en `backend/src/db/migrations/NNN_*.sql`. Se aplican al arrancar, con un advisory lock (dos instancias no migran a la vez), una transacción por migración y la tabla `schema_migrations`.
- **Dos roles.** El dueño del esquema (`ticketing_owner`) migra. La aplicación usa `ticketing_app`, que **no tiene `UPDATE`, `DELETE` ni `TRUNCATE` sobre `audit_log`**. Además un trigger bloquea esas operaciones incluso para el dueño.
- **Dinero:** siempre `integer` en centavos (`*_cents`).

[docs/EXPLAIN.md](docs/EXPLAIN.md) tiene el inventario de índices, el motivo de cada uno y el `EXPLAIN (ANALYZE, BUFFERS)` de las consultas más caras. Se mide con 200.000 entradas y 150.000 escaneos sintéticos. El hallazgo principal:

- La consulta más costosa era la **búsqueda de entradas del portal** (`ILIKE '%texto%'` sobre nombre y email): **734 ms**, porque recorría las 200k entradas del evento.
- Con índices GIN de trigramas (`pg_trgm`) y la consulta reescrita para empezar por las personas que coinciden, baja a **5,5 ms**.
- Se reproduce con `docker compose exec -T db psql -U ticketing_owner -d ticketing -q -f - < docs/explain.sql`.

## Prueba de carga

**200 compradores simultáneos contra las últimas 50 entradas**, por HTTP real contra el stack de compose:

```bash
docker compose up -d
docker compose --profile loadtest run --rm k6                  # evento nuevo con 50 entradas
TARGET=seed docker compose --profile loadtest run --rm k6      # las últimas 50 de E4 del dataset (una vez por base limpia)
```

Qué hace [`loadtest/last-tickets.js`](loadtest/last-tickets.js):

1. En `setup` registra 200 compradores nuevos, para que el login no se mezcle con la medición. Así no toca cuentas del dataset (algunas ya están en su límite de E4) y se puede repetir sin esperar al rate limit.
2. Los 200 VUs reservan **a la vez** y pagan si obtuvieron cupo.
3. En `teardown` consulta las ventas reales del evento en el backend.

La corrida falla si las vendidas no son exactamente 50, si hay un solo 5xx o si hay alguna respuesta inesperada. Resultados en `loadtest/results/`.

| Corrida | Vendidas | 409 SOLD_OUT | 5xx | Reserva p50 / p95 | Pago p50 / p95 |
|---|---|---|---|---|---|
| [Dataset: E4, zona General, últimas 50](loadtest/results/2026-12-03-dataset-E4-ultimas-50.md) | **50** | 150 | 0 | 649 / 741 ms | 442 / 575 ms |
| [Evento nuevo, justo después](loadtest/results/2026-12-03-evento-nuevo.md) | **50** | 150 | 0 | 652 / 720 ms | 477 / 640 ms |

Medido en un contenedor de 4 vCPU con todo el stack en la misma máquina.

**Cómo leer la latencia.** Los 200 requests llegan en el mismo instante y **todos compiten por la misma fila** (la zona). El bloqueo de esa fila los serializa a propósito: es lo que garantiza el invariante. Cada transacción dura pocos milisegundos, y el p50 de unos 600 ms es el tiempo en cola detrás de los demás. La mayoría de los 150 que no alcanzan cupo se cortan antes, en la lectura sin bloqueo, en cuanto ven la zona agotada. En una venta real, con compradores repartidos en varias zonas y segundos, no hay una fila única tan caliente.

## Pruebas automatizadas

```bash
# Necesita un PostgreSQL local. La suite crea y destruye su propia base ticketing_test.
docker run -d --name pg-test -e POSTGRES_PASSWORD=postgres -p 5432:5432 postgres:16.10-alpine
cd backend && npm ci && npm test
# Otra instancia: TEST_ADMIN_DATABASE_URL=postgres://usuario:clave@host:puerto/postgres npm test
```

**84 pruebas** en unos 40 s: e2e contra PostgreSQL real a través de la app Nest completa, más unitarias. No se mockea la base: los invariantes dependen de su comportamiento concurrente.

| Suite | Qué demuestra |
|---|---|
| `e2e/concurrency` | **Invariante 1.** 200 compradores concurrentes vs 50 entradas = exactamente 50 vendidas. Límite por cuenta con 10 reservas simultáneas del mismo usuario. El `CHECK` rechaza cualquier escritura que sobrevenda |
| `e2e/payments` | **Invariante 2.** Doble toque con la misma clave = un cobro, también al reservar. Reintento tras timeout. Pagar con otra clave = 409. Clave reusada con otro cuerpo = 422. Sin clave = 400. Tarjeta rechazada = 402 y se puede reintentar. Precio manipulado por el cliente se ignora. El índice único impide un segundo cobro. Cancelar devuelve cupo. Purga de claves sin habilitar un segundo cobro |
| `e2e/expiry` | El job libera el cupo al vencer. Tras un reinicio sin job, reservar barre las vencidas y no da falso agotado. **Las tres ramas del pago tardío** |
| `e2e/tickets` | Verificación offline del código (la clave privada nunca viaja). Captura vieja = `expired_code`. Código alterado o de otra clave = `invalid_signature`. Transferencia que invalida el código anterior. Ligar a otro teléfono invalida el anterior. Cancelar transferencia. Cierre de transferencias al iniciar el evento. Reembolso idempotente que devuelve cupo y revoca. Plazo de reembolso. Usada = ni reembolso ni transferencia. Entrada transferida no reembolsable por el asistente |
| `e2e/scanner` | Doble ingreso desde dos puertas = un ingreso + incidente visible en el portal. Reenviar el lote no duplica. Feed incremental con `used` y `revoked`. Entrada reembolsada aceptada sin sincronizar = incidente. Firma inválida = incidente. Staff no asignado no abre turno. Reporte de accesos |
| `e2e/offline-doors` | **Invariante 4** con el motor real del teléfono. Dos puertas offline = incidente `double_entry`. Captura vieja expirada. Revocadas rechazadas tras sincronizar. Zona equivocada. Rendimiento del motor |
| `e2e/auth-security` | Registro, login, rotación de refresh y reuso que revoca la sesión. Logout que invalida el access token. Roles. Aislamiento entre organizadores en cada ruta. Rate limiting de auth y compra. Auditoría append-only incluso para el dueño. Búsqueda del portal |
| `e2e/dataset` | **Dataset oficial.** Importación con conteos iguales a `meta.conteos`. Idempotencia. Disponibilidad = aforo − vigentes en las 19 zonas. Cartelera con E4 en venta y E8 próximo. Login de cada rol. Cada caso de `meta.casos_borde`. Staff de otro organizador. Búsqueda `#5`. Cuenta desactivada. 200 compradores contra las últimas 50 de E4 |
| `e2e/waitlist` | **Lista de espera.** Con cupo no se entra a la cola. Posición. Sin duplicados. El cupo liberado va al primero y una compra directa no se lo gana. FIFO estricto aunque la cabeza pida más. Oferta vencida pasa al siguiente. Límite por cuenta = se salta. Salir de la cola. Tres barridos concurrentes no ofrecen el mismo cupo dos veces |
| `e2e/live-access` | **Panel en vivo.** Stream SSE real por HTTP: estado al conectar, cada escaneo (ingreso y doble ingreso) al sincronizar y el estado actualizado. Escaneos de otro evento no se filtran. Organizador ajeno = 404 y sin sesión = 401, sin abrir el stream |
| `unit/ticket-token` | Firma y verificación del código. Falsificación, manipulación, expiración y reloj adelantado. Clave de otro teléfono. UTF-8. **Las copias de `shared/` son idénticas** en backend y app |
| `unit/micro-cache` | TTL y single-flight |

Además:

- `portal`: `npm run build` (type-check + build).
- `mobile`: `npm run typecheck` y `npx expo export --platform android`, que compila el bundle completo.
- `npm audit` da **0 vulnerabilidades** en backend, portal y mobile. Los lockfiles están versionados.
- **Pruebas e2e de la app con Maestro**, ver abajo.
- El workflow de CI ([`.github/workflows/ci.yml`](.github/workflows/ci.yml)) corre todo lo anterior en cada push:

| Job | Qué hace |
|---|---|
| `backend` | `npm audit`, typecheck, build y las 84 pruebas contra PostgreSQL 16 |
| `shared-in-sync` | Las copias de `shared/` en backend y app no divergen |
| `portal` | `npm audit` y build |
| `mobile` | `npm audit`, typecheck y `expo export` del bundle Android |
| `mobile-e2e` | Stack con el dataset, k6 `TARGET=seed`, APK de release y los flujos de Maestro en un emulador Android |
| `dependency-review` | En cada PR, bloquea dependencias nuevas con vulnerabilidades conocidas o licencias GPL/AGPL. Dependabot ([`.github/dependabot.yml`](.github/dependabot.yml)) propone actualizaciones semanales de npm, Docker y Actions |
| `compose` | `docker compose up` desde cero, smoke test y la prueba de carga |

### Pruebas e2e de la app (Maestro)

Tres flujos en [`mobile/.maestro/flows`](mobile/.maestro/flows), contra el stack real con el dataset:

| Flujo | Recorrido |
|---|---|
| `01-compra-y-billetera-sin-red` | Registro, cartelera, "Expo Tech Panama", reservar, pagar, abrir la entrada y ver el código rotativo; luego **modo avión** y el código sigue funcionando |
| `02-escaner-staff` | `staff1` abre turno en "Rock en el Casco", Puerta A; modo avión, indicador sin red, vuelve la red y cierra el turno |
| `03-lista-de-espera` | Con la zona General de E4 agotada, una cuenta nueva se une a la cola, ve su posición y sale |

Localmente, con un emulador Android abierto y el stack en marcha:

```bash
docker compose up -d && TARGET=seed docker compose --profile loadtest run --rm k6
cd mobile
ALLOW_CLEARTEXT=1 EXPO_PUBLIC_API_URL=http://10.0.2.2:3000/api/v1 npx expo prebuild -p android
cd android && ./gradlew assembleRelease && adb install app/build/outputs/apk/release/app-release.apk && cd ..
maestro test .maestro
```

`ALLOW_CLEARTEXT=1` activa un plugin propio ([`mobile/plugins/with-cleartext.js`](mobile/plugins/with-cleartext.js)) que permite HTTP sin TLS en el APK, solo para hablar con el backend local. Los flujos corren en el job `mobile-e2e` de la CI. El entorno donde se desarrolló no tiene emulador Android, así que solo se ejecutan ahí.

## App móvil

Una sola app Expo con dos modos según el rol: **asistente** (cartelera, compra, billetera, transferencias, historial) y **staff** (escáner). Un organizador también puede escanear.

```bash
cd mobile
npm ci
cp .env.example .env      # EXPO_PUBLIC_API_URL: dónde está la API VISTA DESDE EL TELÉFONO
npx expo start            # escanea el QR con Expo Go (SDK 58) o pulsa "a" para el emulador Android
```

- **Emulador Android:** `http://10.0.2.2:3000/api/v1`. Es el valor por defecto.
- **Teléfono físico en la misma red:** `http://<IP-de-tu-PC>:3000/api/v1`.
- **APK instalable:** `npx eas build -p android --profile preview`. Requiere cuenta de Expo; el perfil está en `eas.json`.

**Asistente:**

- **Cartelera** con disponibilidad y precio vigente, y estados de carga, vacío y error en cada pantalla.
- **Checkout** con la cuenta regresiva de la reserva. Una sola clave de idempotencia por intento, así que reintentar es seguro.
- **Billetera offline.** Las entradas y certificados se guardan en SQLite y la clave del teléfono en SecureStore. El QR rotativo se genera **sin red**, firmando el sello cada 10 s en el teléfono.
- **Transferir** por email, aceptar, cancelar y reembolsar.
- **Historial** de compras y entradas con su estado.
- **Lista de espera.** En una zona agotada, "Unirme a la lista de espera". La pantalla "Lista de espera" muestra la posición en la cola y, cuando se libera cupo, la reserva ofrecida con su cuenta regresiva y el botón para pagar.

**Staff:**

- Elegir evento y puerta; abrir el turno requiere red una vez.
- Escanear con la cámara o pegar el código a mano.
- Resultado grande con color.
- Contador de pendientes e indicador de red.
- Sincronización automática cada 15 s y al recuperar red, más un botón manual.
- Lista de escaneos recientes, con los dobles ingresos detectados al sincronizar.
- El turno sobrevive a cerrar la app.

**Para probar el invariante 4 a mano:**

1. Abre dos teléfonos o emuladores con `staff1` y `staff4` en "Rock en el Casco", en puertas distintas.
2. Ponlos en modo avión.
3. Escanea en los dos la misma entrada de `asistente568@correo.test`, que tiene entradas vigentes de E4.
4. Quita el modo avión.
5. Revisa el portal, sección Incidentes.

**Sin dos teléfonos:** `docker compose exec backend node dist/demo/doble-ingreso.js` simula las dos puertas offline con el mismo `ScannerEngine` de la app, contra el stack en marcha. Imprime cada paso, con pausas de 2 s (`DEMO_PAUSE_MS`), y deja el incidente `double_entry` en el portal. Con el portal abierto en **Accesos**, cada escaneo aparece en vivo.

## Portal web

http://localhost:8080. Entra con `org.istmo@ticketing.test` o `admin@ticketing.test`.

- **Eventos:** crear con zonas, fases de precio y puertas. Editar aforo, fases, puertas y staff asignado.
- **Ventas:** por zona y fase, con ingresos brutos, reembolsos, ingresos netos y personas en lista de espera por zona.
- **Entradas:** búsqueda por nombre, email, id o `#id` del dataset, filtro por estado, y reembolsar o anular con motivo obligatorio.
- **Accesos, en vivo:** un stream de Server-Sent Events. Cada escaneo aparece en el feed en cuanto la puerta sincroniza, junto con ingresos por puerta y hora, cuántos están dentro y el estado de cada dispositivo (última sincronización, pendientes reportados). El escáner publica con `pg_notify` dentro de su transacción, así que solo se ve lo confirmado, y funciona igual con varias instancias del backend. Si se corta, reconecta solo.
- **Incidentes:** doble ingreso, firma inválida, escáner desincronizado, pico de compras y entrada después de revocar. Se pueden resolver con una nota.
- **Auditoría:** cada acción administrativa con autor, fecha, entidad, detalles y `requestId`. Es de solo lectura.

## Variables de entorno

En compose **no hay que definir ninguna**. Todas tienen un valor por defecto razonable y los secretos se generan solos. Cada secreto acepta `X` o `X_FILE` (ruta a un archivo), al estilo de los secretos de Docker. Hay un `.env.example` en la raíz con las sobreescribibles.

| Variable | Defecto | |
|---|---|---|
| `JWT_ACCESS_SECRET` | *(generado)* | **Secreto.** HS256 del access token |
| `TICKET_SIGNING_KEY` | *(generado)* | **Secreto.** Semilla Ed25519 del emisor (32 bytes, base64url) |
| `TICKET_PREVIOUS_PUBLIC_KEYS` | — | Públicas anteriores, separadas por coma, para rotar la clave |
| `DB_OWNER_PASSWORD`, `APP_DB_PASSWORD` | *(generado)* | **Secretos.** Roles dueño y aplicación |
| `DATABASE_URL`, `MIGRATION_DATABASE_URL` | — | Alternativa a `DB_HOST`/`DB_PORT`/`DB_NAME`/`DB_OWNER_USER` |
| `DB_POOL_MAX` | 20 | |
| `MIGRATE_ON_BOOT`, `SEED_ON_BOOT`, `SEED_FILE` | true, true, `/data/datos-prueba-ticketing.json` | |
| `SEED_TIME_SHIFT` | auto | `none` importa las fechas tal cual vienen en el dataset |
| `RESERVATION_TTL_SEC` | 600 | Duración de la reserva |
| `EXPIRY_SWEEP_INTERVAL_MS` | 5000 | Frecuencia del job de expiración |
| `IDEMPOTENCY_TTL_HOURS` | 24 | Retención de claves de idempotencia |
| `CODE_MAX_AGE_SEC` | 30 | Antigüedad máxima del sello del QR |
| `RATE_LIMIT_AUTH_PER_MIN` | 10 | Login y registro por IP+email |
| `RATE_LIMIT_AUTH_PER_IP_PER_MIN` | 600 en compose, 300 en el código | Refresh por IP |
| `RATE_LIMIT_PURCHASE_PER_MIN` | 30 | Reservas y pagos por usuario |
| `AVAILABILITY_CACHE_MS` | 1000 | Micro-caché de la cartelera |
| `SPIKE_THRESHOLD_PER_MIN`, `DESYNC_AFTER_SEC` | 300, 600 | Monitor de incidentes |
| `CORS_ORIGINS` | — | Orígenes permitidos, separados por coma. El portal usa el proxy de nginx y no lo necesita |
| `LOG_LEVEL` | info | |
| `PORTAL_PORT`, `BACKEND_PORT`, `DB_PORT` | 8080, 3000, 5433 | Puertos publicados por compose |
| `EXPO_PUBLIC_API_URL` (mobile) | `http://10.0.2.2:3000/api/v1` | |

## Seguridad

- **Sin secretos en el repositorio.**
  - `infra/init-secrets.sh` genera los secretos con `openssl rand` en un volumen de Docker la primera vez.
  - Los servicios los leen con `*_FILE` y no aparecen en `docker inspect` ni en variables de entorno.
  - El backend **se niega a arrancar** si falta alguno: no hay valores por defecto inseguros.
  - `.gitignore` excluye `.env*`, `*.pem`, `*.key` y `secrets/`.
- **Contraseñas** con scrypt (sal por usuario, comparación en tiempo constante). Para un email inexistente se verifica contra un hash ficticio, así que el tiempo de respuesta no revela qué emails existen.
- **Sesiones.**
  - Access token de 15 min.
  - Refresh token opaco, guardado como SHA-256, de un solo uso.
  - Si se reusa un refresh token, se revoca toda la sesión.
  - El logout invalida en el acto.
- **Roles en el servidor.** Un guard global exige autenticación salvo en rutas marcadas `@Public`. Los permisos por evento se comprueban en cada servicio (`assertCanManage`, `assertCanScan`).
- **Rate limiting** en login, registro, refresh, reservar y pagar. Responde `429` con `Retry-After`.
- **Validación** de todo el input con `class-validator`, con whitelist: se descartan los campos desconocidos.
- **Auditoría inmutable.** Hay un trigger, y además el rol de la aplicación no tiene privilegios de modificación.
- **Portal:** nginx con CSP estricta, `X-Frame-Options`, `nosniff` y `Referrer-Policy`. El token vive en `sessionStorage`.
- **Contenedores** sin root (usuario `node`) y con healthchecks.
- **Dependencias** fijadas con lockfile, `npm audit` en 0, dependency review en cada PR y Dependabot. `overrides` fija versiones parcheadas de `glob` y `minimatch`, que llegan como dependencias transitivas de Jest y Expo.

## Observabilidad

- **Logs estructurados en JSON** (pino).
- **Correlation id:** cada request toma `X-Request-Id` del cliente o genera uno. Se devuelve en la respuesta, aparece en cada línea de log y en cada error (`requestId`), y se guarda en la auditoría.
- Se redactan `Authorization`, contraseñas y tokens.
- Los workers registran sus resultados: reservas liberadas, incidentes creados y claves purgadas.

## Decisiones y lo que quedó fuera

El detalle de cada decisión, con alternativas y costos, está en [docs/DECISIONES.md](docs/DECISIONES.md). En resumen:

**Decisiones:**

- **Sin Redis.** Todos los invariantes se resuelven en PostgreSQL, que ya es la fuente de verdad. Agregar Redis para aforo o idempotencia obliga a coordinar dos sistemas y abre fallos parciales. A esta escala, la contención está en una fila y no en el throughput de la base.
- **Rate limiting en memoria.** Es correcto con una sola instancia. Para escalar horizontalmente habría que moverlo a Redis o al balanceador. Es el único estado que impide hoy correr varias réplicas sin cambios; la micro-caché sí admite varias réplicas.
- **Una sola app móvil** con dos modos. El rol decide qué se ve.
- **Pago simulado** en proceso, con la interfaz de una pasarela real (cobro y reembolso, ambos idempotentes).

**Fuera de alcance:**

- **Los flujos de Maestro no se ejecutaron en el entorno de desarrollo**, que no tiene emulador Android. Están escritos y corren en el job `mobile-e2e` de la CI. La lógica crítica del escáner sí está probada en cada corrida, porque es el mismo `ScannerEngine` que corre en el teléfono.
- **No se ha probado todavía en un dispositivo físico.** Compila y empaqueta (`expo export`), pero falta la verificación manual en un teléfono.
- **Fechas del dataset corridas** al día en que se importa, en días enteros. Así el escenario descrito en `referencia_temporal` se mantiene el día que se evalúe.
- **Cambio de teléfono:** ligar la entrada a un teléfono nuevo invalida el anterior. Si el asistente alterna entre dos teléfonos, cada cambio sube la versión. Es intencional: una entrada vale en un solo teléfono a la vez.
