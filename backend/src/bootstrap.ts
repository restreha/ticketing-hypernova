import { INestApplication, RequestMethod, ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { Logger } from 'nestjs-pino';
import { AppModule } from './app.module';
import { AllExceptionsFilter } from './common/http-exception.filter';
import { Errors } from './common/errors';
import { loadConfig } from './config/config';

/** Configuración compartida por main.ts y las pruebas e2e. */
export async function createApp(opts: { logger?: boolean } = {}): Promise<INestApplication> {
  const cfg = loadConfig();
  const app = await NestFactory.create(AppModule, { bufferLogs: true, logger: opts.logger === false ? false : undefined });
  if (opts.logger !== false) app.useLogger(app.get(Logger));
  app.setGlobalPrefix('api/v1', {
    exclude: [
      { path: 'health', method: RequestMethod.GET },
      { path: 'ready', method: RequestMethod.GET },
    ],
  });
  app.useGlobalPipes(
    new ValidationPipe({
      // whitelist: los campos no declarados en el DTO se DESCARTAN (p. ej. un "amountCents"
      // enviado por el cliente nunca llega al servicio). transform: tipa y convierte.
      whitelist: true,
      transform: true,
      exceptionFactory: (errors) => Errors.validation(errors.map((e) => ({ field: e.property, constraints: e.constraints, children: e.children?.length ? e.children : undefined }))),
    }),
  );
  app.useGlobalFilters(new AllExceptionsFilter());
  const http = app.getHttpAdapter().getInstance();
  http.disable('x-powered-by');
  http.set('trust proxy', process.env.TRUST_PROXY ?? 'loopback, linklocal, uniquelocal');
  app.enableCors({ origin: cfg.corsOrigins.length ? cfg.corsOrigins : false, exposedHeaders: ['X-Request-Id', 'Idempotent-Replayed'] });
  app.enableShutdownHooks();
  return app;
}
