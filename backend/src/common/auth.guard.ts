import { CanActivate, ExecutionContext, Inject, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { DbService } from '../db/db.service';
import { AuthUser, IS_PUBLIC, Role, ROLES } from './auth.decorators';
import { Errors } from './errors';

/**
 * Guard global: valida el JWT de acceso y además que la sesión (sid) no esté revocada.
 * Esa consulta (PK) es lo que hace que el logout invalide de verdad, sin esperar a que
 * expire el access token. El rol se lee de la base, no del token, para que un cambio de
 * rol tenga efecto inmediato.
 */
@Injectable()
export class AuthGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly jwt: JwtService,
    private readonly db: DbService,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC, [ctx.getHandler(), ctx.getClass()]);
    const req = ctx.switchToHttp().getRequest();
    const header: string | undefined = req.headers['authorization'];
    const token = header?.startsWith('Bearer ') ? header.slice(7) : undefined;

    if (!token) {
      if (isPublic) return true;
      throw Errors.unauthorized('Falta el token de acceso');
    }
    let payload: { sub: string; sid: string };
    try {
      payload = await this.jwt.verifyAsync(token, { algorithms: ['HS256'] });
    } catch {
      if (isPublic) return true;
      throw Errors.unauthorized('Token de acceso inválido o expirado');
    }
    const row = await this.db.one<{ id: string; email: string; role: Role }>(
      `SELECT u.id, u.email, u.role FROM sessions s JOIN users u ON u.id = s.user_id
        WHERE s.id = $1 AND s.user_id = $2 AND s.revoked_at IS NULL AND u.active`,
      [payload.sid, payload.sub],
    );
    if (!row) {
      if (isPublic) return true;
      throw Errors.unauthorized('La sesión fue cerrada');
    }
    const user: AuthUser = { id: row.id, email: row.email, role: row.role, sessionId: payload.sid };
    req.user = user;

    const roles = this.reflector.getAllAndOverride<Role[] | undefined>(ROLES, [ctx.getHandler(), ctx.getClass()]);
    if (roles && roles.length && user.role !== 'admin' && !roles.includes(user.role)) {
      throw Errors.forbidden();
    }
    return true;
  }
}
