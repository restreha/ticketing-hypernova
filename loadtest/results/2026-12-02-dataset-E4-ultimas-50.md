<!-- TARGET=seed docker compose --profile loadtest run --rm k6  (dataset oficial: evento E4 'Rock en el Casco', zona General, 450 de 500 vendidas) -->
# Resultado de la prueba de carga: 200 compradores vs 50 entradas

Fecha: 2026-12-02T19:27:24.966Z

| Métrica | Valor |
|---|---|
| Entradas vendidas | **50** (esperado 50) |
| Respuestas 409 SOLD_OUT | 150 |
| Errores 5xx | 0 |
| Respuestas inesperadas | 0 |
| Reserva p50 / p95 / max | 564.2 ms / 608.4 ms / 637.1 ms |
| Pago p50 / p95 / max | 425.3 ms / 624.3 ms / 635.1 ms |
| Checks OK | 151 de 151 |
