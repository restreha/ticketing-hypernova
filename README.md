# Ticketing de Eventos y Control de Acceso

Prueba técnica de Hypernova Labs: app móvil (React Native + Expo) para asistentes y staff, backend NestJS sobre PostgreSQL, portal web de administración y prueba de carga reproducible. Incluye los bonus: **lista de espera**, **panel de accesos en vivo** y **pruebas e2e de la app con Maestro**.

> **Para evaluar rápido:**
> 1. `docker compose up` desde un clon limpio (sin `.env` ni pasos manuales; carga el dataset oficial). Portal en http://localhost:8080 con las [credenciales](#credenciales-del-dataset-oficial).
> 2. `docker compose exec backend node dist/demo/escenarios.js` corre los 9 escenarios de la evaluación contra la API real ([detalle](#cómo-verificar-los-9-escenarios-de-la-evaluación)).
> 3. App: [APK de Android](https://github.com/restreha/ticketing-hypernova/releases/tag/apk) o Expo Go ([instrucciones](#arranque)). Doble ingreso con dos escáneres offline: [GIF](#doble-ingreso-con-dos-escáneres-offline).

**Más detalle:** [docs/REFERENCIA.md](docs/REFERENCIA.md) (cada mecanismo, regla de negocio y endpoint) · [docs/DECISIONES.md](docs/DECISIONES.md) (alternativas y costos) · [docs/EXPLAIN.md](docs/EXPLAIN.md) (índices y planes).

## Arranque

Requisito: Docker con Compose v2.

```bash
git clone <este-repo> ticketing && cd ticketing
docker compose up
```

No hay `.env` que copiar ni pasos manuales. `init-secrets` genera los secretos en un volumen; el backend aplica las migraciones versionadas e importa `data/datos-prueba-ticketing.json` (idempotente, en una transacción); nginx sirve el portal ya construido.

| Servicio | URL | Puerto configurable |
|---|---|---|
| Portal | http://localhost:8080 | `PORTAL_PORT` |
| API | http://localhost:3000/api/v1 | `BACKEND_PORT` |
| Liveness / readiness | `/health` · `/ready` | |
| PostgreSQL | `localhost:5433` | `DB_PORT` |

`docker compose down -v` borra todo, incluidos los secretos.

**App móvil.** Dos formas:

- **APK instalable (Android):** descárgalo de la release [`apk`](https://github.com/restreha/ticketing-hypernova/releases/tag/apk) e instálalo en un emulador Android del mismo PC donde corre `docker compose` (apunta a `http://10.0.2.2:3000/api/v1`). Para un teléfono físico, genera uno con tu IP: *Actions → APK instalable → Run workflow* con `http://<IP-de-tu-PC>:3000/api/v1`; queda en la misma release.
- **Expo Go SDK 58** (Android o iPhone; en iPhone, Expo Go pide iniciar sesión con la misma cuenta gratuita de Expo en el teléfono y en `npx expo login`). En Windows PowerShell crea el `.env` con `Set-Content -Encoding ascii`, no con `echo`:

```bash
cd mobile && npm ci
echo "EXPO_PUBLIC_API_URL=http://<IP-de-tu-PC>:3000/api/v1" > .env   # emulador Android: http://10.0.2.2:3000/api/v1
npx expo start
```

## Credenciales (del dataset oficial)

| Rol | Email | Contraseña |
|---|---|---|
| admin | `admin@ticketing.test` | `Admin2026!` |
| organizador | `org.istmo@ticketing.test` (E1, E4, E7) · `org.canal@…` (E2, E5, E8) · `org.pacifico@…` (E3, E6, E9) | `Organizador2026!` |
| staff | `staff1@ticketing.test` … `staff12@…` (`staff1` y `staff4` en E4) | `Staff2026!` |
| asistente | `asistente1@correo.test` … `asistente600@correo.test` | `Asistente2026!` |

**Datos de prueba.** 616 usuarios, 9 eventos, 3.899 entradas y 1.762 ingresos; la importación se verifica contra `meta.conteos`. Las fechas se corren días enteros desde `referencia_temporal` para que el escenario sea el mismo el día que se evalúe. Los casos de `meta.casos_borde` tienen una prueba cada uno: E4 "Rock en el Casco" con las últimas 50 en General, la entrada usada `#5`, la transferencia pendiente #176, el límite alcanzado de `asistente77` en E5 y E5 invisible para `org.istmo`. Detalle en [REFERENCIA, Datos de prueba](docs/REFERENCIA.md#datos-de-prueba).

## Doble ingreso con dos escáneres offline

Dos puertas del evento E4, sin red, aceptan la misma entrada (cada una decide sola con el mismo motor de escaneo de la app). Al volver la red, el servidor registra un ingreso, marca el segundo como duplicado y abre un incidente, que el portal muestra en vivo. Es la salida real de `docker compose exec backend node dist/demo/doble-ingreso.js` con el portal abierto en *Accesos*:

![Doble ingreso con dos escáneres offline](docs/media/doble-ingreso-offline.gif)

## Cómo verificar los 9 escenarios de la evaluación

Con el stack en marcha, un solo comando los corre contra la API real y imprime OK o FALLA por escenario:

```bash
docker compose exec backend node dist/demo/escenarios.js
# El 3 espera a que venza una reserva. Para verlo, antes: RESERVATION_TTL_SEC=20 docker compose up -d backend
```

| # | Escenario | Cómo se garantiza | Prueba automática |
|---|---|---|---|
| 1 | 200 compradores vs 50 entradas | `UPDATE zones … WHERE sold + reserved + n <= capacity` + `CHECK` en la tabla | k6 (abajo) · `e2e/concurrency` · `e2e/dataset` |
| 2 | Doble toque, misma clave | `Idempotency-Key` reclamada en la misma transacción que el cobro + índice único de un cobro por reserva | `e2e/payments` |
| 3 | Reserva vencida | Job cada 5 s con `SKIP LOCKED`; si el proceso se reinicia, el vencimiento vive en la base y reservar barre lo vencido | `e2e/expiry` |
| 4 | Captura de pantalla de hace 1 min | El teléfono firma un sello cada 10 s; el escáner rechaza sellos de más de 30 s (`expired_code`) | `e2e/tickets` |
| 5 | Transferencia | La entrada sube de versión y se publica una revocación `superseded` | `e2e/tickets` · `e2e/dataset` |
| 6 | Dos puertas offline | Cada puerta decide sola; al sincronizar, un ingreso y un incidente `double_entry` | `e2e/offline-doors` · `e2e/scanner` · `dist/demo/doble-ingreso.js` |
| 7 | Reembolso tras uso | `409 TICKET_ALREADY_USED`, también desde el portal | `e2e/tickets` · `e2e/dataset` (#5) |
| 8 | Organizador ajeno | Pertenencia comprobada en cada servicio; responde 404 para no revelar el evento | `e2e/auth-security` (todas las rutas de escritura) |
| 9 | Precio manipulado | El DTO descarta campos desconocidos; el precio sale de la fase vigente al reservar | `e2e/payments` |

## Arquitectura

```
App Expo (asistente: billetera offline · staff: escáner offline)      Portal React (nginx :8080)
                  │ HTTPS /api/v1                                       │ /api (micro-caché 1 s en lecturas públicas)
                  ▼                                                     ▼
        Backend NestJS 11: auth · eventos · compras · entradas · escáner · admin
        workers: expiración + lista de espera, monitor de incidentes · stream SSE de accesos
                  │ SQL directo (pg), transacciones cortas, LISTEN/NOTIFY
                  ▼
        PostgreSQL 16: fuente de verdad de aforo, pagos, entradas, escaneos y auditoría
```

Controladores delgados; la lógica vive en servicios. `shared/` contiene el formato del código y el motor del escáner, el mismo código en el backend y en el teléfono. Sin Redis: los invariantes se resuelven en la misma base y la misma transacción ([DECISIONES, punto 6](docs/DECISIONES.md#6-sin-redis-ni-cola-de-mensajes)).

## Concurrencia y consistencia

- **Aforo.** Un `UPDATE` condicional atómico: PostgreSQL bloquea la fila de la zona y re-evalúa la condición, sin ventana entre leer y escribir. Un `CHECK (sold + reserved <= capacity)` es la segunda barrera. El límite por cuenta usa el mismo patrón. Los bloqueos se toman siempre en el mismo orden: no hay deadlocks.
- **Cobro único.** Idempotencia estilo Stripe en reservar, pagar y reembolsar: misma clave, misma respuesta (`Idempotent-Replayed: true`); misma clave con otro cuerpo, `422`. El índice único parcial `payments(reservation_id)` impide un segundo cobro aunque se purgue la clave.
- **Pago tardío.** Si la reserva venció: se emite si el cupo sigue retenido o se puede volver a tomar; si no, se cobra y se reembolsa en el acto con `409 RESERVATION_EXPIRED_REFUNDED`.
- **Código no falsificable ni copiable.** El servidor firma (Ed25519) un certificado con la clave pública del teléfono; el teléfono firma un sello cada 10 s con una clave que nunca sale del dispositivo. El escáner verifica sin red.
- **Ingreso único.** Cada puerta recuerda lo que admitió y aplica el feed incremental de revocaciones. Los ids de escaneo los genera el dispositivo, así que reenviar un lote no duplica. Lo que no se puede evitar sin red (dos puertas a la vez) se detecta al sincronizar y queda como incidente con evidencia.

Detalle de cada invariante, la tabla de pago tardío y el formato del código: [REFERENCIA](docs/REFERENCIA.md#los-cuatro-invariantes-y-cómo-se-garantizan).

## API

Base `/api/v1`, `Authorization: Bearer <token>`. Errores siempre con la misma forma: `{ "error": { "code": "SOLD_OUT", "message": "…", "details": {} }, "requestId": "…" }`. Cupo agotado es `409`, nunca `500`. Listados con paginación por cursor (`?limit&cursor` → `{ items, nextCursor }`).

| Área | Endpoints |
|---|---|
| Autenticación | `POST /auth/register`, `/auth/login`, `/auth/refresh`, `/auth/logout` · `GET /auth/me` |
| Eventos | `GET /events`, `GET /events/:id` (disponibilidad y precio vigente por zona) |
| Compra | `POST /reservations` (idempotente) · `POST /reservations/:id/pay` (idempotente) · `POST /reservations/:id/cancel` · `GET /me/purchases` |
| Entradas | `GET /me/tickets` · `POST /tickets/:id/credential` (material del código) · `POST /tickets/:id/transfers` · `POST /transfers/:id/accept` · `POST /tickets/:id/refund` (idempotente) |
| Lista de espera | `POST /zones/:id/waitlist` · `GET /me/waitlist` · `POST /waitlist/:id/leave` |
| Escáner | `POST /scanner/devices` · `GET /scanner/events/:id/manifest` · `POST /scanner/shifts` · `POST /scanner/scans/batch` · `GET /scanner/events/:id/revocations?since=` |
| Administración | `/admin/events` (CRUD) · zonas · fases · puertas · staff · `POST /admin/tickets/:id/refund\|void` · `/admin/incidents` · `GET /admin/events/:id/sales\|access` · `GET /admin/events/:id/access/live` (SSE) · `/admin/audit` |
| Operación | `GET /health`, `GET /ready` |

Tabla completa con códigos de error por endpoint: [REFERENCIA, API](docs/REFERENCIA.md#api).

## Performance

**Prueba de carga** ([`loadtest/last-tickets.js`](loadtest/last-tickets.js)): 200 compradores reservan a la vez contra las últimas 50 y pagan si obtuvieron cupo. Falla si no son exactamente 50 o si hay un 5xx.

```bash
TARGET=seed docker compose --profile loadtest run --rm k6   # las últimas 50 de E4 (una vez por base limpia)
docker compose --profile loadtest run --rm k6               # evento nuevo con 50 entradas, repetible
docker compose --profile loadtest run --rm k6 run /loadtest/availability.js   # disponibilidad bajo tráfico
```

| Corrida | Vendidas | 409 SOLD_OUT | 5xx | Reserva p50 / p95 | Pago p50 / p95 |
|---|---|---|---|---|---|
| [Dataset: E4, últimas 50](loadtest/results/2026-12-03-dataset-E4-ultimas-50.md) | **50** | 150 | 0 | 649 / 741 ms | 442 / 575 ms |
| [Evento nuevo](loadtest/results/2026-12-03-evento-nuevo.md) | **50** | 150 | 0 | 652 / 720 ms | 477 / 640 ms |

Los 200 compiten por la misma fila a propósito: el p50 es tiempo de cola detrás del bloqueo, no costo de la transacción.

**Disponibilidad bajo tráfico** ([resultados](loadtest/results/2026-12-03-disponibilidad.md)). Se lee de contadores por zona (O(zonas), nunca `count(*)`), con una micro-caché de 1 s y *single-flight* en el backend, y otra de 1 s en nginx. Con 300 usuarios leyendo sin pausa: **13.900 lecturas/s, p95 45 ms**, y las reservas en paralelo siguen en 235 ms de p50. El dato puede tener hasta unos 2 s de antigüedad, pero la compra siempre decide contra la base: un dato viejo da `409`, nunca sobreventa.

**Índices.** Cada índice está justificado en [docs/EXPLAIN.md](docs/EXPLAIN.md), con `EXPLAIN (ANALYZE, BUFFERS)` sobre 200.000 entradas. La consulta más costosa, la búsqueda del portal, bajó de 734 ms a 5,5 ms con trigramas.

**App.** Listas con `FlatList`/`SectionList`; el QR se recalcula solo al cambiar la ventana de 10 s (`useMemo`, componente memoizado); el motor del escáner decide en pocos ms con 20.000 revocaciones.

## Pruebas

```bash
docker run -d --name pg-test -e POSTGRES_PASSWORD=postgres -p 5432:5432 postgres:16.10-alpine
cd backend && npm ci && npm test
```

**84 pruebas** contra PostgreSQL real, sin mocks de la base, a través de la app Nest completa: compra y concurrencia, idempotencia, expiración y pago tardío, código y transferencias, reembolsos, escaneo offline y sincronización, permisos, rate limiting, auditoría, dataset oficial, lista de espera y stream en vivo. Además, 3 flujos de **Maestro** para la app ([`mobile/.maestro`](mobile/.maestro)): compra con la billetera en modo avión, escáner y lista de espera.

La CI ([`.github/workflows/ci.yml`](.github/workflows/ci.yml)) corre en cada push: pruebas del backend, build del portal, typecheck y bundle de la app, `npm audit` en los tres paquetes, Maestro en un emulador Android, `docker compose up` desde cero con smoke test y las pruebas de carga, y dependency review en cada PR. Detalle por suite: [REFERENCIA, Pruebas](docs/REFERENCIA.md#pruebas-automatizadas).

## Variables de entorno

En compose no hace falta definir ninguna. Cada secreto acepta `X` o `X_FILE`.

| Variable | Defecto | |
|---|---|---|
| `JWT_ACCESS_SECRET`, `TICKET_SIGNING_KEY`, `DB_OWNER_PASSWORD`, `APP_DB_PASSWORD` | *(generados)* | Secretos; el backend no arranca sin ellos |
| `TICKET_PREVIOUS_PUBLIC_KEYS` | — | Claves públicas anteriores, para rotar la del emisor |
| `PORTAL_PORT`, `BACKEND_PORT`, `DB_PORT` | 8080, 3000, 5433 | Puertos publicados |
| `RESERVATION_TTL_SEC` | 600 | Duración de la reserva |
| `EXPIRY_SWEEP_INTERVAL_MS` | 5000 | Job de expiración y lista de espera |
| `CODE_MAX_AGE_SEC` | 30 | Antigüedad máxima del sello del QR |
| `RATE_LIMIT_AUTH_PER_MIN`, `RATE_LIMIT_AUTH_PER_IP_PER_MIN`, `RATE_LIMIT_PURCHASE_PER_MIN` | 10, 600, 30 | Límites de login, refresh y compra |
| `AVAILABILITY_CACHE_MS` | 1000 | Micro-caché de la cartelera |
| `IDEMPOTENCY_TTL_HOURS` | 24 | Retención de claves |
| `MIGRATE_ON_BOOT`, `SEED_ON_BOOT`, `SEED_TIME_SHIFT` | true, true, auto | `SEED_TIME_SHIFT=none` importa las fechas tal cual |
| `LOG_LEVEL`, `CORS_ORIGINS`, `DB_POOL_MAX` | info, —, 20 | |
| `EXPO_PUBLIC_API_URL` (app) | `http://10.0.2.2:3000/api/v1` | API vista desde el teléfono |

Lista completa: [REFERENCIA, Variables de entorno](docs/REFERENCIA.md#variables-de-entorno).

## Seguridad y observabilidad

- Sin secretos en el repo: se generan en el primer arranque y se leen como archivos.
- Contraseñas con scrypt; access token de 15 min; refresh de un solo uso, y si se reusa se revoca la sesión.
- Roles en el servidor y pertenencia del evento en cada servicio; rate limiting con `429` y `Retry-After`.
- Validación en el borde con whitelist; auditoría de solo inserción (trigger + rol sin privilegios).
- Logs JSON (pino) con `X-Request-Id` de correlación en cada línea, en cada error y en la auditoría.

## Decisiones y limitaciones

Cada decisión, con sus alternativas y su costo, está en [docs/DECISIONES.md](docs/DECISIONES.md). Lo que quedó fuera, a sabiendas:

- **Rate limiting en memoria:** correcto con una instancia; con varias réplicas iría a Redis o al balanceador.
- **Pasarela de pago simulada**, con la misma interfaz idempotente que una real.
- **Sin notificaciones push:** la app consulta transferencias y lista de espera al abrir la pantalla.
- **Los flujos de Maestro solo corren en la CI** (en verde): el entorno de desarrollo no tenía emulador Android.
- **Sin despliegue en la nube:** el bonus de despliegue (GCP, Azure o infraestructura propia) se omitió; todo corre con `docker compose`.
