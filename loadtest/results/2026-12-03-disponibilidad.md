# Disponibilidad bajo tráfico de lectura

Fecha: 2026-12-03. Script: [`loadtest/availability.js`](../availability.js). Stack de compose en un contenedor de 4 vCPU, con k6 en la misma máquina.

300 usuarios consultan sin pausa el detalle de "Rock en el Casco" durante 30 s. A los 10 s, 20 compradores reservan en el mismo evento.

| Medición | Lecturas por nginx (micro-caché HTTP de 1 s) | Lecturas directo al backend |
|---|---|---|
| Lecturas por segundo | **13.900** | 2.060 |
| Lectura p50 / p95 | **13 / 45 ms** | 125 / 214 ms |
| Errores | 0 de 416.615 | 0 de 62.172 |
| Reserva p50 / p95 (en paralelo a las lecturas) | **235 ms / 1,09 s** | 6,97 s / 13,44 s |
| Desfase hasta ver la reserva en la cartelera, p50 / p95 / máx | 1,14 / 1,95 / 2,39 s | 0,22 / 0,34 / 0,36 s |

**Lectura.** Directo al backend, PostgreSQL no es el problema: la micro-caché del backend deja pasar como mucho una consulta por segundo por evento. Lo que se satura es la CPU del proceso Node respondiendo 2.000 peticiones por segundo, y las compras quedan en la cola del event loop. Con la micro-caché de nginx delante, las lecturas no llegan a Node y la compra mantiene su latencia normal. El costo es que la disponibilidad mostrada puede tener hasta unos 2 s de antigüedad (1 s en nginx + 1 s en el backend). La compra siempre decide contra la base, así que un dato viejo nunca permite sobrevender: como mucho, alguien ve un cupo que ya no está y recibe `409 SOLD_OUT`.
