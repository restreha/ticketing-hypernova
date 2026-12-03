import { Inject, Injectable, Logger, MessageEvent, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { Client } from 'pg';
import { defer, filter, interval, map, merge, Observable, Subject, switchMap, takeUntil, throttleTime, timer } from 'rxjs';
import { AuthUser } from '../common/auth.decorators';
import { APP_CONFIG, AppConfig } from '../config/config';
import { EventAccessService } from '../scanner/event-access.service';
import { ACCESS_CHANNEL, AccessNotice } from '../scanner/access-notice';
import { AdminOpsService } from './admin-ops.service';

/**
 * Panel de accesos en vivo (bonus) con Server-Sent Events.
 *
 * El escáner publica cada escaneo con pg_notify dentro de su transacción, así que el aviso
 * sale solo si el escaneo se confirmó. Este servicio escucha el canal con UNA conexión
 * dedicada (LISTEN) y reparte a los clientes del portal conectados a ese evento:
 *   - "snapshot": el mismo reporte de GET /admin/events/:id/access, al conectar y como
 *     máximo una vez por segundo cuando hay escaneos nuevos;
 *   - "scan": cada escaneo, para el feed;
 *   - "ping": cada 15 s, para que proxies y el navegador no corten la conexión.
 *
 * Con LISTEN/NOTIFY funciona igual con varias instancias del backend: cada una escucha el
 * mismo canal. El stream se cierra a los 10 minutos y el portal reconecta, con lo que la
 * autorización se vuelve a comprobar con un token vigente.
 */
@Injectable()
export class LiveAccessService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(LiveAccessService.name);
  private readonly notices = new Subject<AccessNotice>();
  private client?: Client;
  private closing = false;
  private retry?: NodeJS.Timeout;

  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly access: EventAccessService,
    private readonly ops: AdminOpsService,
  ) {}

  async onModuleInit() {
    await this.listen();
  }

  private async listen() {
    const client = new Client({ connectionString: this.config.databaseUrl });
    client.on('notification', (n) => {
      if (n.channel !== ACCESS_CHANNEL || !n.payload) return;
      try {
        this.notices.next(JSON.parse(n.payload));
      } catch {
        /* aviso mal formado: se ignora */
      }
    });
    const reconnect = (err?: unknown) => {
      if (this.closing || this.client !== client) return;
      this.client = undefined;
      this.logger.warn({ err }, 'conexión LISTEN perdida; se reintenta en 2 s');
      client.end().catch(() => undefined);
      this.retry = setTimeout(() => void this.listen(), 2000);
      this.retry.unref();
    };
    client.on('error', reconnect);
    client.on('end', () => reconnect());
    this.client = client;
    try {
      await client.connect();
      await client.query(`LISTEN ${ACCESS_CHANNEL}`);
    } catch (err) {
      reconnect(err);
    }
  }

  /** Avisos de un evento (lo usan el stream y las pruebas). */
  noticesFor(eventId: string): Observable<AccessNotice> {
    return this.notices.pipe(filter((n) => n.eventId === eventId));
  }

  async stream(user: AuthUser, eventId: string, opts: { maxMs?: number; pingMs?: number } = {}): Promise<Observable<MessageEvent>> {
    // Se valida ANTES de abrir el stream: un evento ajeno responde 404 normal, no un stream vacío.
    await this.access.assertCanManage(user, eventId);
    const scans = this.noticesFor(eventId);
    const snapshot = () => defer(() => this.ops.accessReport(user, eventId)).pipe(map((data) => ({ type: 'snapshot', data }) as MessageEvent));
    return merge(
      snapshot(),
      scans.pipe(map((data) => ({ type: 'scan', data }) as MessageEvent)),
      scans.pipe(
        throttleTime(1000, undefined, { leading: true, trailing: true }),
        switchMap(() => snapshot()),
      ),
      interval(opts.pingMs ?? 15_000).pipe(map(() => ({ type: 'ping', data: { t: new Date().toISOString() } }) as MessageEvent)),
    ).pipe(takeUntil(timer(opts.maxMs ?? 10 * 60_000)));
  }

  async onModuleDestroy() {
    this.closing = true;
    if (this.retry) clearTimeout(this.retry);
    this.notices.complete();
    await this.client?.end().catch(() => undefined);
  }
}
