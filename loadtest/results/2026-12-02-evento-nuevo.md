<!-- docker compose --profile loadtest run --rm k6  (evento nuevo con 50 entradas) -->
# Resultado de la prueba de carga: 200 compradores vs 50 entradas

Fecha: 2026-12-02T18:22:00.433Z

| Métrica | Valor |
|---|---|
| Entradas vendidas | **50** (esperado 50) |
| Respuestas 409 SOLD_OUT | 150 |
| Errores 5xx | 0 |
| Respuestas inesperadas | 0 |
| Reserva p50 / p95 / max | 610.8 ms / 680.6 ms / 731.4 ms |
| Pago p50 / p95 / max | 451.4 ms / 652.6 ms / 711.8 ms |
| Checks OK | 151 de 151 |
