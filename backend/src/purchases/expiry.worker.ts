import { Inject, Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { IdempotencyService } from '../common/idempotency.service';
import { APP_CONFIG, AppConfig } from '../config/config';
import { PurchasesService } from './purchases.service';
import { WaitlistService } from './waitlist.service';

/**
 * Job de expiración de reservas (cada EXPIRY_SWEEP_INTERVAL_MS, 5 s por defecto).
 *
 * ¿Qué pasa si el proceso se reinicia? Nada se pierde: el estado vive en PostgreSQL
 * (reservations.expires_at). Al arrancar, el job corre de inmediato y libera todo lo
 * vencido. Mientras tanto, la compra nunca vende de más (las vencidas siguen contando
 * como reservadas, es decir, el error es conservador) y, si una zona parece agotada
 * pero tiene reservas vencidas, reserve() las barre en el momento y reintenta.
 *
 * Después de liberar, ofrece el cupo a la lista de espera (WaitlistService.promote).
 * El mismo job purga, una vez por hora, las claves de idempotencia vencidas.
 */
@Injectable()
export class ExpiryWorker implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(ExpiryWorker.name);
  private timer?: NodeJS.Timeout;
  private running = false;
  private lastPurge = 0;

  constructor(
    private readonly purchases: PurchasesService,
    private readonly idempotency: IdempotencyService,
    private readonly waitlist: WaitlistService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  onApplicationBootstrap() {
    if (this.config.expirySweepIntervalMs <= 0) return;
    void this.tick();
    this.timer = setInterval(() => void this.tick(), this.config.expirySweepIntervalMs);
    this.timer.unref();
  }

  async tick() {
    if (this.running) return;
    this.running = true;
    try {
      await this.purchases.expireDue();
      // El cupo recién liberado va primero a la lista de espera.
      await this.waitlist.promote();
      if (Date.now() - this.lastPurge > 3_600_000) {
        this.lastPurge = Date.now();
        const n = await this.idempotency.purgeOlderThan(this.config.idempotencyTtlHours);
        if (n) this.logger.log({ deleted: n }, 'claves de idempotencia vencidas purgadas');
      }
    } catch (e) {
      this.logger.error({ err: e }, 'fallo al expirar reservas');
    } finally {
      this.running = false;
    }
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }
}
