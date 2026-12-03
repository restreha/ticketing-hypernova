import { Body, Controller, Get, Headers, HttpCode, Param, ParseUUIDPipe, Post, Res } from '@nestjs/common';
import { IsEmail, IsString, Length } from 'class-validator';
import { Response } from 'express';
import { AuthUser, CurrentUser } from '../common/auth.decorators';
import { TicketsService } from './tickets.service';

export class CredentialDto {
  /** Clave pública Ed25519 (32 bytes) generada en el teléfono, en base64url. */
  @IsString()
  @Length(43, 44)
  publicKey: string;
}

export class TransferDto {
  @IsEmail()
  toEmail: string;
}

@Controller()
export class TicketsController {
  constructor(private readonly tickets: TicketsService) {}

  @Get('me/tickets')
  mine(@CurrentUser() user: AuthUser) {
    return this.tickets.mine(user);
  }

  @HttpCode(200)
  @Post('tickets/:id/credential')
  credential(@CurrentUser() user: AuthUser, @Param('id', new ParseUUIDPipe()) id: string, @Body() dto: CredentialDto) {
    return this.tickets.credential(user, id, dto.publicKey);
  }

  @Post('tickets/:id/transfers')
  transfer(@CurrentUser() user: AuthUser, @Param('id', new ParseUUIDPipe()) id: string, @Body() dto: TransferDto) {
    return this.tickets.transfer(user, id, dto.toEmail);
  }

  @Get('me/transfers/incoming')
  incoming(@CurrentUser() user: AuthUser) {
    return this.tickets.incoming(user);
  }

  @Get('me/transfers/outgoing')
  outgoing(@CurrentUser() user: AuthUser) {
    return this.tickets.outgoing(user);
  }

  @HttpCode(200)
  @Post('transfers/:id/accept')
  accept(@CurrentUser() user: AuthUser, @Param('id', new ParseUUIDPipe()) id: string) {
    return this.tickets.accept(user, id);
  }

  @HttpCode(200)
  @Post('transfers/:id/cancel')
  cancel(@CurrentUser() user: AuthUser, @Param('id', new ParseUUIDPipe()) id: string) {
    return this.tickets.cancelTransfer(user, id);
  }

  /** Reembolso: mueve dinero, así que requiere Idempotency-Key. */
  @Post('tickets/:id/refund')
  async refund(@CurrentUser() user: AuthUser, @Param('id', new ParseUUIDPipe()) id: string, @Headers('idempotency-key') key: string, @Res() res: Response) {
    const r = await this.tickets.refund(user, id, key);
    if (r.replayed) res.setHeader('Idempotent-Replayed', 'true');
    return res.status(r.statusCode).json(r.body);
  }
}
