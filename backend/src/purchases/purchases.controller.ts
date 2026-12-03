import { Body, Controller, Get, Headers, HttpCode, Param, ParseUUIDPipe, Post, Res } from '@nestjs/common';
import { Response } from 'express';
import { AuthUser, CurrentUser, RateLimit } from '../common/auth.decorators';
import { StoredResult } from '../common/idempotency.service';
import { PayDto, ReserveDto, WaitlistJoinDto } from './purchases.dto';
import { PurchasesService } from './purchases.service';
import { WaitlistService } from './waitlist.service';

const PURCHASE_LIMIT = { bucket: 'purchase', by: 'user', limitConfigKey: 'rateLimitPurchasePerMin' } as const;

function send(res: Response, r: StoredResult) {
  if (r.replayed) res.setHeader('Idempotent-Replayed', 'true');
  return res.status(r.statusCode).json(r.body);
}

@Controller()
export class PurchasesController {
  constructor(
    private readonly purchases: PurchasesService,
    private readonly waitlist: WaitlistService,
  ) {}

  // ------------------------------------------------------------ lista de espera
  /** Unirse a la cola de una zona agotada. 409 SEATS_AVAILABLE si hay cupo para reservar directo. */
  @RateLimit(PURCHASE_LIMIT)
  @Post('zones/:zoneId/waitlist')
  joinWaitlist(@CurrentUser() user: AuthUser, @Param('zoneId', new ParseUUIDPipe()) zoneId: string, @Body() dto: WaitlistJoinDto) {
    return this.waitlist.join(user, zoneId, dto.quantity);
  }

  @Get('me/waitlist')
  myWaitlist(@CurrentUser() user: AuthUser) {
    return this.waitlist.mine(user);
  }

  @HttpCode(200)
  @Post('waitlist/:id/leave')
  leaveWaitlist(@CurrentUser() user: AuthUser, @Param('id', new ParseUUIDPipe()) id: string) {
    return this.waitlist.leave(user, id);
  }

  /** Reserva temporal del cupo. Requiere Idempotency-Key. */
  @RateLimit(PURCHASE_LIMIT)
  @Post('reservations')
  async reserve(@CurrentUser() user: AuthUser, @Body() dto: ReserveDto, @Headers('idempotency-key') key: string, @Res() res: Response) {
    return send(res, await this.purchases.reserve(user, { zoneId: dto.zoneId, quantity: dto.quantity }, key));
  }

  @Get('reservations/:id')
  get(@CurrentUser() user: AuthUser, @Param('id', new ParseUUIDPipe()) id: string) {
    return this.purchases.getReservation(user, id);
  }

  /** Pago (simulado) y emisión. Requiere Idempotency-Key. El monto lo decide el servidor. */
  @RateLimit(PURCHASE_LIMIT)
  @Post('reservations/:id/pay')
  async pay(
    @CurrentUser() user: AuthUser,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: PayDto,
    @Headers('idempotency-key') key: string,
    @Res() res: Response,
  ) {
    return send(res, await this.purchases.pay(user, id, { paymentToken: dto.paymentToken }, key));
  }

  @HttpCode(200)
  @Post('reservations/:id/cancel')
  cancel(@CurrentUser() user: AuthUser, @Param('id', new ParseUUIDPipe()) id: string) {
    return this.purchases.cancel(user, id);
  }

  @Get('me/purchases')
  history(@CurrentUser() user: AuthUser) {
    return this.purchases.history(user);
  }
}
