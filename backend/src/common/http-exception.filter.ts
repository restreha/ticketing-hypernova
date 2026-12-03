import { ArgumentsHost, Catch, ExceptionFilter, HttpException, HttpStatus, Logger } from '@nestjs/common';
import { Request, Response } from 'express';
import { AppError, mapPgError } from './errors';

@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  private readonly logger = new Logger('Errors');

  catch(exception: unknown, host: ArgumentsHost) {
    const ctx = host.switchToHttp();
    const res = ctx.getResponse<Response>();
    const req = ctx.getRequest<Request & { id?: string }>();
    const requestId = String(req.id ?? res.getHeader('x-request-id') ?? '');

    let status = HttpStatus.INTERNAL_SERVER_ERROR;
    let body: { code: string; message: string; details?: unknown } = { code: 'INTERNAL', message: 'Error interno' };

    const pg = mapPgError(exception);
    const ex = pg ?? exception;
    if (ex instanceof AppError) {
      status = ex.getStatus();
      body = { code: ex.code, message: ex.message, details: ex.details };
    } else if (ex instanceof HttpException) {
      status = ex.getStatus();
      const r = ex.getResponse() as any;
      body = {
        code: status === 404 ? 'NOT_FOUND' : status === 413 ? 'PAYLOAD_TOO_LARGE' : `HTTP_${status}`,
        message: typeof r === 'string' ? r : (r?.message ?? ex.message),
      };
    }
    if (status >= 500) this.logger.error({ err: exception, requestId }, 'unhandled error');
    res.status(status).json({ error: body, requestId });
  }
}
