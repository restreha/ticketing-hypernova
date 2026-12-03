import { Body, Controller, Get, HttpCode, Post, Req } from '@nestjs/common';
import { Request } from 'express';
import { AuthUser, CurrentUser, Public, RateLimit } from '../common/auth.decorators';
import { DbService } from '../db/db.service';
import { LoginDto, RefreshDto, RegisterDto } from './auth.dto';
import { AuthService } from './auth.service';

const AUTH_LIMITS = [
  { bucket: 'auth-account', by: 'ip+email', limitConfigKey: 'rateLimitAuthPerMin' },
  { bucket: 'auth-ip', by: 'ip', limitConfigKey: 'rateLimitAuthPerIpPerMin' },
] as const;

@Controller('auth')
export class AuthController {
  constructor(
    private readonly auth: AuthService,
    private readonly db: DbService,
  ) {}

  @Public()
  @RateLimit(...AUTH_LIMITS)
  @Post('register')
  async register(@Body() dto: RegisterDto, @Req() req: Request) {
    await this.auth.register(dto.email, dto.password, dto.fullName);
    return this.auth.login(dto.email, dto.password, req.headers['user-agent']);
  }

  @Public()
  @RateLimit(...AUTH_LIMITS)
  @HttpCode(200)
  @Post('login')
  login(@Body() dto: LoginDto, @Req() req: Request) {
    return this.auth.login(dto.email, dto.password, req.headers['user-agent']);
  }

  @Public()
  @RateLimit({ bucket: 'auth-refresh', by: 'ip', limitConfigKey: 'rateLimitAuthPerIpPerMin' })
  @HttpCode(200)
  @Post('refresh')
  refresh(@Body() dto: RefreshDto) {
    return this.auth.refresh(dto.refreshToken);
  }

  @HttpCode(204)
  @Post('logout')
  async logout(@CurrentUser() user: AuthUser) {
    await this.auth.logout(user.sessionId);
  }

  @Get('me')
  async me(@CurrentUser() user: AuthUser) {
    const u = await this.db.one(`SELECT id, email, full_name AS "fullName", role, created_at AS "createdAt" FROM users WHERE id = $1`, [user.id]);
    return u;
  }
}
