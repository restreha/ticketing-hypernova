import { Inject, Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { APP_CONFIG, AppConfig } from '../config/config';
import { DbService } from '../db/db.service';

/**
 * Detecta incidentes que no nacen de un request:
 *  - scanner_desync: dispositivo con turno abierto que no sincroniza hace DESYNC_AFTER_SEC.
 *    (índice único parcial: a lo sumo uno abierto por dispositivo; se auto-resuelve al sincronizar)
 *  - purchase_spike: más de SPIKE_THRESHOLD_PER_MIN entradas reservadas en un minuto para un evento
 *    (como mucho un incidente cada 5 minutos por evento).
 */
@Injectable()
export class IncidentMonitorWorker implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(IncidentMonitorWorker.name);
  private timer?: NodeJS.Timeout;

  constructor(
    private readonly db: DbService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  onApplicationBootstrap() {
    if (process.env.INCIDENT_MONITOR_INTERVAL_MS === '0') return;
    const every = Number(process.env.INCIDENT_MONITOR_INTERVAL_MS ?? 30_000);
    this.timer = setInterval(() => void this.tick().catch((e) => this.logger.error({ err: e }, 'monitor falló')), every);
    this.timer.unref();
  }

  async tick() {
    await this.db.query(
      `INSERT INTO incidents (event_id, kind, severity, device_id, details)
       SELECT DISTINCT ON (d.id) sh.event_id, 'scanner_desync', 'medium', d.id,
              jsonb_build_object('lastSyncAt', d.last_sync_at, 'pendingReported', d.pending_reported, 'thresholdSec', $1::int)
         FROM shifts sh
         JOIN devices d ON d.id = sh.device_id
         JOIN events e ON e.id = sh.event_id
        WHERE sh.ended_at IS NULL
          AND e.ends_at > now()
          AND COALESCE(d.last_sync_at, sh.started_at) < now() - make_interval(secs => $1::int)
        ORDER BY d.id, sh.started_at DESC
       ON CONFLICT DO NOTHING`,
      [this.config.desyncAfterSec],
    );
    await this.db.query(
      `INSERT INTO incidents (event_id, kind, severity, details)
       SELECT r.event_id, 'purchase_spike', 'low', jsonb_build_object('ticketsLastMinute', sum(r.quantity), 'distinctUsers', count(DISTINCT r.user_id), 'threshold', $1::int)
         FROM reservations r
        WHERE r.created_at > now() - interval '1 minute'
        GROUP BY r.event_id
       HAVING sum(r.quantity) > $1
          AND NOT EXISTS (SELECT 1 FROM incidents i WHERE i.event_id = r.event_id AND i.kind = 'purchase_spike' AND i.created_at > now() - interval '5 minutes')`,
      [this.config.spikeThresholdPerMin],
    );
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }
}
