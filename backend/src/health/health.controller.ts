import { Controller, Get, HttpStatus, Res } from '@nestjs/common';
import { Response } from 'express';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { Public } from '../common/auth.decorators';
import { DbService } from '../db/db.service';

@Controller()
export class HealthController {
  constructor(private readonly db: DbService) {}

  /** Liveness: el proceso responde. No toca dependencias. */
  @Public()
  @Get('health')
  health() {
    return { status: 'ok', uptimeSec: Math.round(process.uptime()) };
  }

  /** Readiness: la base responde y todas las migraciones del código están aplicadas. */
  @Public()
  @Get('ready')
  async ready(@Res() res: Response) {
    try {
      const expected = readdirSync(join(__dirname, '..', 'db', 'migrations')).filter((f) => f.endsWith('.sql')).length;
      const applied = await this.db.one<{ n: number }>(`SELECT count(*)::int AS n FROM schema_migrations`);
      const ok = (applied?.n ?? 0) >= expected;
      return res.status(ok ? HttpStatus.OK : HttpStatus.SERVICE_UNAVAILABLE).json({ status: ok ? 'ready' : 'migrating', migrations: { expected, applied: applied?.n ?? 0 } });
    } catch (e) {
      return res.status(HttpStatus.SERVICE_UNAVAILABLE).json({ status: 'unavailable', error: (e as Error).message });
    }
  }
}
