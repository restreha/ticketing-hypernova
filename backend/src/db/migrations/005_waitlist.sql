-- Lista de espera por zona (bonus). Cola FIFO: cuando se libera cupo (vencimiento,
-- cancelación, reembolso o anulación), el job ofrece el cupo al primero de la cola
-- creándole una reserva normal con el mismo UPDATE atómico de siempre. La persona tiene
-- el TTL de la reserva para pagar; si no paga, la reserva vence y el cupo pasa al siguiente.
CREATE TYPE waitlist_status AS ENUM ('waiting', 'offered', 'cancelled', 'skipped');

CREATE TABLE waitlist_entries (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id        uuid NOT NULL REFERENCES events(id),
  zone_id         uuid NOT NULL REFERENCES zones(id),
  user_id         uuid NOT NULL REFERENCES users(id),
  quantity        int NOT NULL CHECK (quantity BETWEEN 1 AND 10),
  status          waitlist_status NOT NULL DEFAULT 'waiting',
  reservation_id  uuid REFERENCES reservations(id),
  skip_reason     text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  resolved_at     timestamptz,
  CONSTRAINT waitlist_offer_has_reservation CHECK ((status = 'offered') = (reservation_id IS NOT NULL))
);

-- Una sola entrada en espera por persona y zona.
CREATE UNIQUE INDEX waitlist_one_waiting_uq ON waitlist_entries (zone_id, user_id) WHERE status = 'waiting';
-- La cola: el job toma la cabeza por (zone_id, created_at, id) y la posición se cuenta con el mismo índice.
CREATE INDEX waitlist_queue_idx ON waitlist_entries (zone_id, created_at, id) WHERE status = 'waiting';
CREATE INDEX waitlist_user_idx ON waitlist_entries (user_id, created_at DESC);
