import { randomUUID } from 'node:crypto';
import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { JwtModule } from '@nestjs/jwt';
import { LoggerModule } from 'nestjs-pino';
import { AdminEventsService } from './admin/admin-events.service';
import { AdminOpsService } from './admin/admin-ops.service';
import { LiveAccessService } from './admin/live-access.service';
import { AdminController } from './admin/admin.controller';
import { AuditService } from './audit/audit.service';
import { AuthController } from './auth/auth.controller';
import { AuthService } from './auth/auth.service';
import { AuthGuard } from './common/auth.guard';
import { IdempotencyService } from './common/idempotency.service';
import { RateLimitGuard } from './common/rate-limit.guard';
import { APP_CONFIG, AppConfig, loadConfig } from './config/config';
import { IssuerService } from './crypto/issuer.service';
import { DbModule } from './db/db.module';
import { EventsController } from './events/events.controller';
import { EventsService } from './events/events.service';
import { HealthController } from './health/health.controller';
import { IncidentMonitorWorker } from './incidents/incident-monitor.worker';
import { ExpiryWorker } from './purchases/expiry.worker';
import { PaymentGateway } from './purchases/payment-gateway';
import { PurchasesController } from './purchases/purchases.controller';
import { PurchasesService } from './purchases/purchases.service';
import { WaitlistService } from './purchases/waitlist.service';
import { EventAccessService } from './scanner/event-access.service';
import { ScannerController } from './scanner/scanner.controller';
import { ScannerService } from './scanner/scanner.service';
import { TicketOpsService } from './tickets/ticket-ops.service';
import { TicketsController } from './tickets/tickets.controller';
import { TicketsService } from './tickets/tickets.service';

@Module({
  imports: [
    DbModule,
    LoggerModule.forRootAsync({
      useFactory: () => {
        const cfg = loadConfig();
        return {
          pinoHttp: {
            level: cfg.logLevel,
            // Identificador de correlación: se respeta X-Request-Id entrante o se genera uno,
            // se devuelve en la respuesta y aparece en cada línea de log del request.
            genReqId: (req, res) => {
              const incoming = req.headers['x-request-id'];
              const id = typeof incoming === 'string' && /^[\w-]{8,64}$/.test(incoming) ? incoming : randomUUID();
              res.setHeader('X-Request-Id', id);
              return id;
            },
            customProps: (req: any) => ({ userId: req.user?.id }),
            redact: ['req.headers.authorization', 'req.headers.cookie', 'req.body.password', 'req.body.refreshToken'],
            autoLogging: { ignore: (req) => req.url === '/health' || req.url === '/ready' },
          },
        };
      },
    }),
    JwtModule.registerAsync({
      global: true,
      inject: [APP_CONFIG],
      useFactory: (cfg: AppConfig) => ({ secret: cfg.jwtAccessSecret, signOptions: { algorithm: 'HS256' } }),
    }),
  ],
  controllers: [HealthController, AuthController, EventsController, PurchasesController, TicketsController, ScannerController, AdminController],
  providers: [
    // Orden importa: primero autenticación, luego rate limit (que puede limitar por usuario).
    { provide: APP_GUARD, useClass: AuthGuard },
    { provide: APP_GUARD, useClass: RateLimitGuard },
    AuthService,
    AuditService,
    IdempotencyService,
    IssuerService,
    EventsService,
    PaymentGateway,
    PurchasesService,
    WaitlistService,
    ExpiryWorker,
    TicketOpsService,
    TicketsService,
    EventAccessService,
    ScannerService,
    AdminEventsService,
    AdminOpsService,
    LiveAccessService,
    IncidentMonitorWorker,
  ],
})
export class AppModule {}
