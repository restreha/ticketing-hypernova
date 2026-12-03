# Decisiones de diseño

Cada decisión tiene el mismo formato: qué se eligió, qué alternativas había, por qué se eligió así y qué costo tiene.

## 1. Aforo: `UPDATE` condicional en la fila de la zona

**Elegido.** `UPDATE zones SET reserved = reserved + n WHERE id = $1 AND sold + reserved + n <= capacity`, más un `CHECK` en la tabla.

**Alternativas.**

| Alternativa | Por qué no |
|---|---|
| `SELECT count(*)` + `INSERT` | Tiene una ventana de carrera. Para cerrarla hace falta `SERIALIZABLE` y reintentos, o un lock explícito |
| `SELECT ... FOR UPDATE` + `UPDATE` | Es correcto, pero son dos viajes a la base con el bloqueo tomado |
| Una fila por asiento con `FOR UPDATE SKIP LOCKED` | Reparte la contención, pero obliga a pre-crear una fila por entrada y complica cambiar el aforo |
| Contador en Redis (`DECR`) | Rápido, pero hay que reconciliar con la base si el proceso cae entre `DECR` y `COMMIT` |

**Por qué.** Es una sola sentencia, atómica, sin reintentos, y es fácil de razonar. El `CHECK` vuelve imposible la sobreventa aunque alguien escriba mal otra consulta.

**Costo.** Todas las compras de una zona se serializan en una fila. Cada transacción dura unos milisegundos y la lectura sin bloqueo corta a los que llegan con la zona ya agotada. Si una sola zona necesitara miles de compras por segundo, el paso siguiente sería partir el contador en N sub-filas ("buckets") y sumarlas.

## 2. Idempotencia en la misma transacción

**Elegido.** Tabla `idempotency_keys` con clave primaria `(user_id, scope, key)`. La clave se reclama y la respuesta se guarda en la misma transacción que la operación.

**Alternativa.** Un middleware que guarda la respuesta después del `COMMIT`. Si el proceso muere entre el `COMMIT` y el guardado, el reintento ejecuta dos veces.

**Por qué.** O pasa todo (la operación y su respuesta guardada) o no pasa nada. La clave es por usuario y por *scope*, por ejemplo `pay:<reserva>`: un cliente no puede chocar con la clave de otro.

**Costo.** Una escritura extra por operación de dinero, despreciable. Las claves se purgan a las 24 h. Después de ese plazo, el índice único de pagos sigue impidiendo el doble cobro.

## 3. Pago tardío: cobrar y reembolsar en vez de rechazar

Ver la tabla en el README. En una pasarela real la confirmación puede llegar cuando el cargo ya se capturó, así que "rechazar" no es una opción honesta. Si queda cupo se emite, porque el comprador pagó de buena fe. Si no queda, se reembolsa en el acto y queda el rastro contable.

## 4. Código QR: certificado del servidor + firma del teléfono

**Alternativas.**

| Alternativa | Por qué no |
|---|---|
| QR estático firmado por el servidor | Una captura de pantalla sirve para siempre |
| TOTP con un secreto compartido por entrada | El escáner necesita todos los secretos de todas las entradas: si roban un escáner, se pueden clonar todas |
| QR con token opaco validado online | No cumple el requisito de validar sin red |

**Elegido.** El servidor firma un certificado que incluye la clave pública del teléfono. El teléfono firma cada ventana de 10 s.

- El escáner solo tiene claves públicas, así que robar un escáner no permite fabricar nada.
- La clave privada del titular nunca sale del teléfono.
- Una captura caduca en 30 s.

**Costo.** Cambiar de teléfono requiere red para ligar la nueva clave, y eso invalida el teléfono anterior. Si el teléfono pierde su almacén seguro, hay que volver a ligar la entrada con red.

## 5. Escaneo offline: el servidor decide al sincronizar

Cada puerta decide sola con lo que sabe: firma, revocaciones sincronizadas y lo que ya admitió. Es imposible evitar al 100 % que dos puertas sin red admitan la misma entrada en el mismo minuto. Lo que sí se garantiza:

- **Detección:** el servidor lo detecta y abre un incidente con evidencia completa.
- **Propagación:** en cuanto cada puerta sincroniza, recibe la revocación `used` y la rechaza desde ahí.
- **Ventana acotada:** se cierra con la sincronización cada 15 s. El incidente `scanner_desync` alerta de dispositivos que llevan más de 10 min sin subir.
- **Idempotencia:** el id del escaneo lo genera el dispositivo, así que reintentar es gratis.

## 6. Sin Redis ni cola de mensajes

Cada pieza adicional con estado es otro punto de fallo parcial que hay que reconciliar. PostgreSQL cubre todo lo necesario:

- locks de fila;
- `SKIP LOCKED` para el job de expiración;
- índices parciales únicos para la idempotencia de negocio;
- un feed de revocaciones con `seq`.

Lo que se movería a Redis al escalar horizontalmente es el rate limiting, que hoy es en memoria. Los invariantes no dependen de él.

## 7. SQL directo, sin ORM

Los invariantes se apoyan en SQL específico de PostgreSQL. Escrito a mano se lee y se revisa tal cual, y la prueba de concurrencia ejercita exactamente esa sentencia. A cambio hay más código repetido en el mapeo de filas a objetos.

## 8. NestJS 11 y no 12

Nest 12 y `@nestjs/jwt` 12 se publican solo como ESM. Jest con ts-jest no los carga sin modo experimental. Nest 11 sigue soportado y no cambia nada del diseño.

## 9. Ed25519 con `@noble/curves`

`@noble/curves` está auditado, es JavaScript puro y funciona igual en Node y en Hermes (React Native) sin módulos nativos. Verifica en unos 1,6 ms. tweetnacl tardaba unos 20 ms y hacía lenta una puerta con miles de escaneos.

## 10. Una sola app móvil con dos modos

El brief pide una app con experiencia de asistente y de staff. Una app con el modo según el rol evita duplicar autenticación, cliente HTTP y almacenamiento. El staff ve el escáner y el asistente la billetera.

## 11. Secretos generados en el primer arranque

El requisito es `docker compose up` sin pasos manuales y sin secretos en el repo. Un contenedor `init-secrets` los genera con `openssl rand` en un volumen. Los servicios los leen como archivos (`*_FILE`) y no como variables, así que no aparecen en `docker inspect`. En producción el mismo mecanismo `*_FILE` sirve para Docker o Kubernetes secrets.

## 12. Dataset oficial: fechas corridas e ids deterministas

**Fechas.** El dataset está escrito desde `referencia_temporal` (2026-09-01). Importarlo tal cual dejaría todos los eventos en el pasado el día de la evaluación, y los casos borde dejarían de existir (E4 con 50 cupos y en venta, E8 próximo). Todas las fechas se corren el mismo número de días enteros, calculado al importar. Se conservan el orden, las duraciones y la hora local de cada evento. El corrimiento queda registrado en `seed_imports` y `SEED_TIME_SHIFT=none` lo desactiva.

**Ids.** Los ids del dataset son enteros que se repiten entre listas de usuarios: el asistente 101 y el admin 101 son personas distintas. Se descartó guardar el entero como clave, porque obligaría a cambiar el esquema y a mezclar dos espacios de ids. Cada registro recibe un UUID v5 derivado de (tipo, id). Es estable entre corridas, así que las pruebas pueden referirse a `sid('entrada', 5)`. El id de la entrada se guarda además en `tickets.external_ref` para buscarla como `#5`.

**Una sola transacción.** La importación completa ocurre en una transacción y se marca en `seed_imports`. Es idempotente sin `ON CONFLICT` en cada tabla, y no puede dejar contadores de aforo a medias.

## 13. Lista de espera: la cola usa el mismo camino que una compra

**Elegido.** Una tabla `waitlist_entries` con cola FIFO por zona. El job de expiración, cada 5 s, ofrece el cupo liberado a la cabeza creándole una **reserva normal** con `reserveInTx`, el mismo `UPDATE` condicional del punto 1. Mientras haya cola, una compra directa en la zona responde `SOLD_OUT`.

**Alternativas.**

| Alternativa | Por qué no |
|---|---|
| Ofrecer el cupo dentro de cada transacción que lo libera (reembolso, cancelación, vencimiento) | Son cuatro caminos distintos que tendrían que conocer la cola, y cada uno alargaría su transacción. Con el job hay un solo punto, a costa de hasta 5 s de demora |
| Retener el cupo "para la lista" sin crear reserva | Sería un segundo contador de aforo con sus propias reglas. Con una reserva, el pago, el vencimiento y el pago tardío ya están resueltos y probados |
| Avisar y dejar que todos compitan | No es una cola: gana el más rápido, no el primero |

**Por qué.** El invariante 1 no gana ningún camino nuevo hacia el aforo. Un advisory lock por zona (`pg_try_advisory_xact_lock`) evita que dos instancias del job ofrezcan el mismo cupo, y hay una prueba con tres barridos concurrentes.

**Costo.** FIFO estricto: si la cabeza pide 4 y se liberan 2, nadie avanza hasta que haya 4. Es lo justo para quien llegó primero, pero puede dejar cupo libre un rato. Saltar a quien pide menos sería un cambio pequeño en `promoteZone`, si el negocio lo prefiere. No hay notificaciones push: la app consulta la lista cada 5 s mientras está abierta.

## 14. Panel en vivo con Server-Sent Events y LISTEN/NOTIFY

**Elegido.** `GET /admin/events/:id/access/live` es un stream SSE. El escáner publica cada escaneo con `pg_notify` **dentro de su transacción**, así que el aviso sale solo si se confirmó. El backend escucha con una conexión dedicada y reparte a los portales conectados a ese evento.

**Alternativas.**

| Alternativa | Por qué no |
|---|---|
| Polling cada pocos segundos (lo que había) | Funciona, pero cada pestaña abierta repite seis consultas y el feed de escaneos individuales no existe |
| WebSocket | El tráfico es de un solo sentido. SSE es HTTP normal: pasa por nginx y por el guard de autenticación sin cambios |
| Un `EventEmitter` en memoria | No funciona con más de una instancia del backend. `LISTEN/NOTIFY` sí, sin agregar Redis |

**Costo.** El navegador no permite `Authorization` en `EventSource`, así que el portal lee el stream con `fetch`. El token se valida al abrir el stream: por eso se cierra a los 10 minutos y el portal reconecta, con lo que una sesión cerrada deja de recibir datos en ese plazo como máximo. El estado completo se recalcula como mucho una vez por segundo por cliente conectado.

## 15. Maestro en la CI con un APK de release

**Elegido.** Flujos de Maestro (YAML) contra un APK de release en un emulador Android de la CI, con el backend real y el dataset oficial.

**Por qué.** Maestro prueba la app como la usa una persona, por texto en pantalla, sin instrumentar el código; y puede activar el modo avión, que es justo lo que hay que demostrar. Detox exige configuración nativa y un build de pruebas aparte. El APK de release lleva el JS empaquetado y no depende de Metro.

**Costo.** El job tarda varios minutos. El entorno de desarrollo no tiene emulador Android, así que los flujos se ejecutan solo en la CI. El APK de prueba permite HTTP sin TLS para llegar al backend local, con un plugin que solo se activa con `ALLOW_CLEARTEXT=1`.

## 16. Micro-caché HTTP en nginx para la disponibilidad

**Elegido.** nginx cachea 1 s las dos rutas públicas de disponibilidad (`/events` y `/events/:id`), con `proxy_cache_lock` y `use_stale updating`, además de la micro-caché de 1 s del backend.

**Por qué.** Al medir 300 lectores sin pausa directo contra el backend, PostgreSQL estaba tranquilo (la micro-caché deja pasar una consulta por segundo), pero la CPU de Node se saturaba respondiendo 2.000 peticiones por segundo y las reservas, que comparten el event loop, subían a 7 s de p50. Con nginx delante, las lecturas no llegan a Node: 13.900 lecturas/s y reservas en 235 ms ([resultados](../loadtest/results/2026-12-03-disponibilidad.md)). En producción, un CDN hace lo mismo.

**Costo.** La disponibilidad mostrada puede tener hasta unos 2 s de antigüedad. No afecta la garantía, porque la compra siempre decide contra la base. Solo se cachean rutas públicas e iguales para todos, y nginx borra el header `Authorization` antes de pasarlas.

## Fuera de alcance (decidido, no olvidado)

| Ítem | Motivo |
|---|---|
| Rate limiting distribuido | Una instancia. Ver el punto 6 |
| Pasarela real | Simulada con la misma interfaz (cobro y reembolso idempotentes) |
| Notificaciones push (transferencias, oferta de la lista de espera) | La app consulta al abrir la pantalla; la lista de espera, cada 5 s mientras está abierta |
| Ejecutar Maestro en el entorno de desarrollo | No hay emulador Android. Los flujos corren en la CI, en un emulador Android 34, y pasan |
| Despliegue en la nube (bonus) | Omitido a propósito: el entregable corre completo con `docker compose`. Si se hiciera, iría a GCP (Cloud Run + Cloud SQL) o infraestructura propia, nunca Vercel |
| Video del doble ingreso | Reemplazado por un GIF generado con la demo real (`docs/media/doble-ingreso-offline.gif`, en el README) |
| Verificación manual en un teléfono físico | Pendiente: la app compila y empaqueta, pero no se ha ejecutado en un dispositivo |
