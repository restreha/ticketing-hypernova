<!-- docker compose --profile loadtest run --rm k6  (evento nuevo con 50 entradas, corrido inmediatamente después) -->
# Resultado de la prueba de carga: 200 compradores vs 50 entradas

Fecha: 2026-12-02T19:27:39.287Z

| Métrica | Valor |
|---|---|
| Entradas vendidas | **50** (esperado 50) |
| Respuestas 409 SOLD_OUT | 150 |
| Errores 5xx | 0 |
| Respuestas inesperadas | 0 |
| Reserva p50 / p95 / max | 632.8 ms / 745.6 ms / 760.2 ms |
| Pago p50 / p95 / max | 562.8 ms / 767.8 ms / 809.9 ms |
| Checks OK | 151 de 151 |
