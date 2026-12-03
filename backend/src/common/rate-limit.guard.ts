import { CanActivate, ExecutionContext, Inject, Injectable, OnModuleDestroy } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { APP_CONFIG, AppConfig } from '../config/config';
import { RATE_LIMIT, RateLimitSpec } from './auth.decorators';
import { AppError } from './errors';

/**
 * Rate limiting de ventana fija en memoria del proceso.
 * Decisión: el stack corre una sola instancia del backend; con varias instancias este
 * contador se movería a Redis (INCR + EXPIRE) sin cambiar los decoradores.
 */
@Injectable()
export class RateLimitGuard implements CanActivate, OnModuleDestroy {
  private readonly windows = new Map<string, { count: number; resetAt: number }>();
  private readonly timer: NodeJS.Timeout;

  constructor(
    private readonly reflector: Reflector,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {
    this.timer = setInterval(() => this.cleanup(), 60_000);
    this.timer.unref();
  }

  canActivate(ctx: ExecutionContext): boolean {
    const specs = this.reflector.get<RateLimitSpec[] | undefined>(RATE_LIMIT, ctx.getHandler());
    if (!specs) return true;
    const req = ctx.switchToHttp().getRequest();
    const res = ctx.switchToHttp().getResponse();
    const now = Date.now();
    for (const spec of specs) {
      const limit = this.config[spec.limitConfigKey];
      const ip = req.ip ?? 'unknown';
      const who =
        spec.by === 'ip' ? ip
        : spec.by === 'user' ? (req.user?.id ?? ip)
        : `${ip}|${String(req.body?.email ?? '').toLowerCase()}`;
      const key = `${spec.bucket}:${who}`;
      let w = this.windows.get(key);
      if (!w || w.resetAt <= now) {
        w = { count: 0, resetAt: now + 60_000 };
        this.windows.set(key, w);
      }
      w.count++;
      if (w.count > limit) {
        res.setHeader('Retry-After', Math.ceil((w.resetAt - now) / 1000));
        throw new AppError('RATE_LIMITED', 'Demasiadas solicitudes, intenta en un momento', 429, { bucket: spec.bucket });
      }
    }
    return true;
  }

  private cleanup() {
    const now = Date.now();
    for (const [k, w] of this.windows) if (w.resetAt <= now) this.windows.delete(k);
  }

  onModuleDestroy() {
    clearInterval(this.timer);
  }
}
