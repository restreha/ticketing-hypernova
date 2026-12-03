import { Inject, Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { APP_CONFIG, AppConfig } from '../config/config';
import { PurchasesService } from './purchases.service';

/**
 * Job de expiración de reservas (cada EXPIRY_SWEEP_INTERVAL_MS, 5 s por defecto).
 *
 * ¿Qué pasa si el proceso se reinicia? Nada se pierde: el estado vive en PostgreSQL
 * (reservations.expires_at). Al arrancar, el job corre de inmediato y libera todo lo
 * vencido. Mientras tanto, la compra nunca vende de más (las vencidas siguen contando
 * como reservadas, es decir, el error es conservador) y, si una zona parece agotada
 * pero tiene reservas vencidas, reserve() las barre en el momento y reintenta.
 */
@Injectable()
export class ExpiryWorker implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(ExpiryWorker.name);
  private timer?: NodeJS.Timeout;
  private running = false;

  constructor(
    private readonly purchases: PurchasesService,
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
