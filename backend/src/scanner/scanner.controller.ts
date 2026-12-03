import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import { AuthUser, CurrentUser, Public, Roles } from '../common/auth.decorators';
import { IssuerService } from '../crypto/issuer.service';
import { RegisterDeviceDto, ScanBatchDto, StartShiftDto } from './scanner.dto';
import { ScannerService } from './scanner.service';

@Controller('scanner')
@Roles('staff', 'organizer')
export class ScannerController {
  constructor(
    private readonly scanner: ScannerService,
    private readonly issuer: IssuerService,
  ) {}

  /** Claves públicas del emisor: no son secretas. */
  @Public()
  @Get('keys')
  keys() {
    return { keys: this.issuer.publicKeys() };
  }

  @Post('devices')
  register(@CurrentUser() user: AuthUser, @Body() dto: RegisterDeviceDto) {
    return this.scanner.registerDevice(user, dto.name, dto.platform);
  }

  @Get('events')
  events(@CurrentUser() user: AuthUser) {
    return this.scanner.myEvents(user);
  }

  @Get('events/:eventId/manifest')
  manifest(@CurrentUser() user: AuthUser, @Param('eventId', new ParseUUIDPipe()) eventId: string) {
    return this.scanner.manifest(user, eventId);
  }

  @Post('shifts')
  startShift(@CurrentUser() user: AuthUser, @Body() dto: StartShiftDto) {
    return this.scanner.startShift(user, dto.deviceId, dto.eventId, dto.gateId);
  }

  @HttpCode(200)
  @Post('shifts/:id/end')
  endShift(@CurrentUser() user: AuthUser, @Param('id', new ParseUUIDPipe()) id: string) {
    return this.scanner.endShift(user, id);
  }

  @Get('events/:eventId/revocations')
  revocations(
    @CurrentUser() user: AuthUser,
    @Param('eventId', new ParseUUIDPipe()) eventId: string,
    @Query('since') since = '0',
    @Query('limit') limit = '5000',
    @Query('deviceId') deviceId?: string,
  ) {
    const s = Math.max(0, Number.parseInt(since, 10) || 0);
    const l = Math.min(Math.max(1, Number.parseInt(limit, 10) || 5000), 10000);
    return this.scanner.revocations(user, eventId, s, l, deviceId && /^[0-9a-f-]{36}$/i.test(deviceId) ? deviceId : undefined);
  }

  @HttpCode(200)
  @Post('scans/batch')
  upload(@CurrentUser() user: AuthUser, @Body() dto: ScanBatchDto) {
    return this.scanner.uploadBatch(user, dto);
  }
}
