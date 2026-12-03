import { createParamDecorator, ExecutionContext, SetMetadata } from '@nestjs/common';

export type Role = 'attendee' | 'staff' | 'organizer' | 'admin';

export interface AuthUser {
  id: string;
  email: string;
  role: Role;
  sessionId: string;
}

export const IS_PUBLIC = 'isPublic';
/** Endpoint sin autenticación (login, registro, cartelera, health). */
export const Public = () => SetMetadata(IS_PUBLIC, true);

export const ROLES = 'roles';
/** Roles permitidos. admin siempre pasa. Verificado en el servidor por RolesGuard. */
export const Roles = (...roles: Role[]) => SetMetadata(ROLES, roles);

export const CurrentUser = createParamDecorator((_: unknown, ctx: ExecutionContext): AuthUser => {
  return ctx.switchToHttp().getRequest().user;
});

export const RATE_LIMIT = 'rateLimit';
export interface RateLimitSpec {
  bucket: string;
  /** Clave: ip, user o ip+email (para frenar fuerza bruta sobre una cuenta). */
  by: 'ip' | 'user' | 'ip+email';
  limitConfigKey: 'rateLimitAuthPerMin' | 'rateLimitAuthPerIpPerMin' | 'rateLimitPurchasePerMin';
}
export const RateLimit = (...specs: RateLimitSpec[]) => SetMetadata(RATE_LIMIT, specs);
