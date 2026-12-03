import { HttpException, HttpStatus } from '@nestjs/common';

/**
 * Error de dominio con código estable y accionable. El filtro global lo convierte en
 *   { "error": { "code": "SOLD_OUT", "message": "...", "details": {...} }, "requestId": "..." }
 */
export class AppError extends HttpException {
  constructor(
    public readonly code: string,
    message: string,
    status: HttpStatus,
    public readonly details?: Record<string, unknown>,
  ) {
    super({ code, message, details }, status);
  }
}

export const Errors = {
  validation: (details: unknown) => new AppError('VALIDATION_FAILED', 'La solicitud no es válida', HttpStatus.BAD_REQUEST, { issues: details }),
  unauthorized: (msg = 'Credenciales inválidas o sesión expirada') => new AppError('UNAUTHORIZED', msg, HttpStatus.UNAUTHORIZED),
  forbidden: (msg = 'No tienes permiso para esta acción') => new AppError('FORBIDDEN', msg, HttpStatus.FORBIDDEN),
  notFound: (what: string) => new AppError('NOT_FOUND', `${what} no existe o no tienes acceso`, HttpStatus.NOT_FOUND),
  conflict: (code: string, msg: string, details?: Record<string, unknown>) => new AppError(code, msg, HttpStatus.CONFLICT, details),
  unprocessable: (code: string, msg: string, details?: Record<string, unknown>) => new AppError(code, msg, HttpStatus.UNPROCESSABLE_ENTITY, details),
  paymentRequired: (code: string, msg: string, details?: Record<string, unknown>) => new AppError(code, msg, HttpStatus.PAYMENT_REQUIRED, details),
  badRequest: (code: string, msg: string, details?: Record<string, unknown>) => new AppError(code, msg, HttpStatus.BAD_REQUEST, details),
  tooMany: () => new AppError('RATE_LIMITED', 'Demasiadas solicitudes, intenta en un momento', HttpStatus.TOO_MANY_REQUESTS),
};

/** Mapea violaciones de restricciones de PostgreSQL a errores accionables (nunca un 500 por cupo). */
export function mapPgError(err: any): AppError | undefined {
  if (!err || typeof err.code !== 'string') return undefined;
  switch (err.code) {
    case '23514': // check_violation
      if (err.constraint === 'zone_capacity_not_exceeded') return Errors.conflict('SOLD_OUT', 'No queda cupo en la zona');
      return Errors.unprocessable('CONSTRAINT_VIOLATION', 'Los datos violan una regla de negocio', { constraint: err.constraint });
    case '23505':
      return Errors.conflict('DUPLICATE', 'El recurso ya existe', { constraint: err.constraint });
    case '23P01':
      return Errors.unprocessable('OVERLAPPING_PHASES', 'Las fases de precio de la zona se solapan', { constraint: err.constraint });
    case '23503':
      return Errors.unprocessable('INVALID_REFERENCE', 'Referencia a un recurso inexistente', { constraint: err.constraint });
    case '22P02':
      return Errors.badRequest('INVALID_ID', 'Identificador con formato inválido');
    default:
      return undefined;
  }
}
