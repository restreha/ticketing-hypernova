<!-- TARGET=seed docker compose --profile loadtest run --rm k6  (últimas 50 de 500 del evento 'Último Cupo Fest' del dataset) -->
# Resultado de la prueba de carga: 200 compradores vs 50 entradas

Fecha: 2026-12-02T18:23:16.172Z

| Métrica | Valor |
|---|---|
| Entradas vendidas | **50** (esperado 50) |
| Respuestas 409 SOLD_OUT | 150 |
| Errores 5xx | 0 |
| Respuestas inesperadas | 0 |
| Reserva p50 / p95 / max | 599.8 ms / 638.1 ms / 684.5 ms |
| Pago p50 / p95 / max | 449.6 ms / 603.4 ms / 654.1 ms |
| Checks OK | 151 de 151 |
