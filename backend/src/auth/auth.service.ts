import { createHash, randomBytes } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { APP_CONFIG, AppConfig } from '../config/config';
import { DbService, Queryable } from '../db/db.service';
import { DUMMY_HASH, hashPassword, verifyPassword } from '../crypto/password';
import { Errors } from '../common/errors';
import { Role } from '../common/auth.decorators';

export interface TokenPair {
  accessToken: string;
  refreshToken: string;
  accessTokenExpiresIn: number;
  user: { id: string; email: string; fullName: string; role: Role };
}

const sha256 = (s: string) => createHash('sha256').update(s).digest();

/**
 * Access token: JWT HS256 corto (15 min) con sub (usuario) y sid (sesión).
 * Refresh token: valor opaco aleatorio, guardado solo como hash, de UN solo uso.
 * Cada refresh rota el token. Si alguien presenta un refresh ya usado (robado y
 * reutilizado), se revoca la sesión completa (detección de reuso de OAuth 2.1).
 */
@Injectable()
export class AuthService {
  constructor(
    private readonly db: DbService,
    private readonly jwt: JwtService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  async register(email: string, password: string, fullName: string, role: Role = 'attendee', client?: Queryable, organizerId: string | null = null) {
    const hash = await hashPassword(password);
    const q = client ?? this.db.pool;
    const res = await q.query(
      `INSERT INTO users (email, password_hash, full_name, role, organizer_id) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (email) DO NOTHING
       RETURNING id, email, full_name, role`,
      [email.trim(), hash, fullName.trim(), role, organizerId],
    );
    if (res.rowCount === 0) throw Errors.conflict('EMAIL_TAKEN', 'Ya existe una cuenta con ese correo');
    const u = res.rows[0];
    return { id: u.id as string, email: u.email as string, fullName: u.full_name as string, role: u.role as Role };
  }

  async login(email: string, password: string, userAgent?: string): Promise<TokenPair> {
    const user = await this.db.one(`SELECT id, email, full_name, role, password_hash, active FROM users WHERE email = $1`, [email.trim()]);
    const ok = await verifyPassword(password, user?.password_hash ?? DUMMY_HASH);
    // Cuenta desactivada: misma respuesta que credenciales malas (no se revela el estado).
    if (!user || !ok || !user.active) throw Errors.unauthorized('Correo o contraseña incorrectos');
    return this.db.tx(async (c) => {
      const s = await c.query(`INSERT INTO sessions (user_id, user_agent) VALUES ($1, $2) RETURNING id`, [user.id, userAgent?.slice(0, 200) ?? null]);
      return this.issue(c, s.rows[0].id, { id: user.id, email: user.email, fullName: user.full_name, role: user.role });
    });
  }

  async refresh(refreshToken: string): Promise<TokenPair> {
    const hash = sha256(refreshToken);
    return this.db.tx(async (c) => {
      // Consumo atómico: dos refresh simultáneos con el mismo token no pueden ganar ambos.
      const used = await c.query(
        `UPDATE refresh_tokens rt SET used_at = now()
          FROM sessions s
         WHERE rt.token_hash = $1 AND rt.used_at IS NULL AND rt.expires_at > now()
           AND s.id = rt.session_id AND s.revoked_at IS NULL
         RETURNING rt.session_id`,
        [hash],
      );
      if (used.rowCount === 0) {
        const prior = await c.query(`SELECT session_id, used_at FROM refresh_tokens WHERE token_hash = $1`, [hash]);
        if (prior.rows[0]?.used_at) {
          await c.query(`UPDATE sessions SET revoked_at = now(), revoked_reason = 'refresh_reuse' WHERE id = $1 AND revoked_at IS NULL`, [prior.rows[0].session_id]);
          return null; // se confirma la revocación y luego se responde 401
        }
        throw Errors.unauthorized('Refresh token inválido o expirado');
      }
      const sessionId = used.rows[0].session_id;
      const u = (await c.query(`SELECT u.id, u.email, u.full_name, u.role, u.active FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.id = $1`, [sessionId])).rows[0];
      if (!u.active) throw Errors.unauthorized('La cuenta está desactivada');
      return this.issue(c, sessionId, { id: u.id, email: u.email, fullName: u.full_name, role: u.role });
    }).then((r) => {
      if (!r) throw Errors.unauthorized('Refresh token reutilizado: la sesión fue revocada');
      return r;
    });
  }

  async logout(sessionId: string) {
    await this.db.query(`UPDATE sessions SET revoked_at = now(), revoked_reason = 'logout' WHERE id = $1 AND revoked_at IS NULL`, [sessionId]);
  }

  private async issue(c: Queryable, sessionId: string, user: TokenPair['user']): Promise<TokenPair> {
    const refreshToken = randomBytes(32).toString('base64url');
    await c.query(
      `INSERT INTO refresh_tokens (session_id, token_hash, expires_at) VALUES ($1, $2, now() + make_interval(secs => $3))`,
      [sessionId, sha256(refreshToken), this.config.refreshTokenTtlSec],
    );
    const accessToken = await this.jwt.signAsync({ sub: user.id, sid: sessionId }, { expiresIn: this.config.accessTokenTtlSec });
    return { accessToken, refreshToken, accessTokenExpiresIn: this.config.accessTokenTtlSec, user };
  }
}
