import { Body, Controller, Delete, Get, Header, HttpCode, MessageEvent, Param, ParseUUIDPipe, Patch, Post, Query, Req, Sse } from '@nestjs/common';
import { Observable } from 'rxjs';
import { Request } from 'express';
import { CreateUserDto } from '../auth/auth.dto';
import { AuthUser, CurrentUser, Roles } from '../common/auth.decorators';
import { AdminEventsService } from './admin-events.service';
import { AdminOpsService } from './admin-ops.service';
import { LiveAccessService } from './live-access.service';
import { AssignStaffDto, CreateEventDto, GateDto, PhaseDto, ReasonDto, ResolveIncidentDto, UpdateEventDto, UpdateZoneDto, ZoneDto } from './admin.dto';

const rid = (req: Request) => String((req as any).id ?? '');
const uuid = new ParseUUIDPipe();

/** Portal de administración. Roles verificados en el servidor; la pertenencia del evento, en cada servicio. */
@Controller('admin')
@Roles('organizer')
export class AdminController {
  constructor(
    private readonly events: AdminEventsService,
    private readonly ops: AdminOpsService,
    private readonly live: LiveAccessService,
  ) {}

  // --------------------------------------------------------------- eventos
  @Get('events')
  list(@CurrentUser() u: AuthUser) {
    return this.events.list(u);
  }

  @Post('events')
  create(@CurrentUser() u: AuthUser, @Body() dto: CreateEventDto, @Req() req: Request) {
    return this.events.create(u, dto, rid(req));
  }

  @Get('events/:id')
  detail(@CurrentUser() u: AuthUser, @Param('id', uuid) id: string) {
    return this.events.detail(u, id);
  }

  @Patch('events/:id')
  update(@CurrentUser() u: AuthUser, @Param('id', uuid) id: string, @Body() dto: UpdateEventDto, @Req() req: Request) {
    return this.events.update(u, id, dto, rid(req));
  }

  @Post('events/:id/zones')
  addZone(@CurrentUser() u: AuthUser, @Param('id', uuid) id: string, @Body() dto: ZoneDto, @Req() req: Request) {
    return this.events.addZone(u, id, dto, rid(req));
  }

  @Patch('zones/:zoneId')
  updateZone(@CurrentUser() u: AuthUser, @Param('zoneId', uuid) zoneId: string, @Body() dto: UpdateZoneDto, @Req() req: Request) {
    return this.events.updateZone(u, zoneId, dto, rid(req));
  }

  @Post('zones/:zoneId/phases')
  addPhase(@CurrentUser() u: AuthUser, @Param('zoneId', uuid) zoneId: string, @Body() dto: PhaseDto, @Req() req: Request) {
    return this.events.addPhase(u, zoneId, dto, rid(req));
  }

  @Delete('phases/:phaseId')
  deletePhase(@CurrentUser() u: AuthUser, @Param('phaseId', uuid) phaseId: string, @Req() req: Request) {
    return this.events.deletePhase(u, phaseId, rid(req));
  }

  @Post('events/:id/gates')
  addGate(@CurrentUser() u: AuthUser, @Param('id', uuid) id: string, @Body() dto: GateDto, @Req() req: Request) {
    return this.events.addGate(u, id, dto, rid(req));
  }

  @Post('events/:id/staff')
  assignStaff(@CurrentUser() u: AuthUser, @Param('id', uuid) id: string, @Body() dto: AssignStaffDto, @Req() req: Request) {
    return this.events.assignStaff(u, id, dto.email, rid(req));
  }

  @Delete('events/:id/staff/:userId')
  removeStaff(@CurrentUser() u: AuthUser, @Param('id', uuid) id: string, @Param('userId', uuid) userId: string, @Req() req: Request) {
    return this.events.removeStaff(u, id, userId, rid(req));
  }

  @Get('staff-users')
  staffUsers(@CurrentUser() u: AuthUser) {
    return this.events.staffUsers(u);
  }

  @Post('users')
  createUser(@CurrentUser() u: AuthUser, @Body() dto: CreateUserDto, @Req() req: Request) {
    return this.ops.createUser(u, dto, rid(req));
  }

  // --------------------------------------------------------------- reportes
  @Get('events/:id/sales')
  sales(@CurrentUser() u: AuthUser, @Param('id', uuid) id: string) {
    return this.ops.sales(u, id);
  }

  @Get('events/:id/access')
  accessReport(@CurrentUser() u: AuthUser, @Param('id', uuid) id: string) {
    return this.ops.accessReport(u, id);
  }

  /** Panel de accesos en vivo (Server-Sent Events). Ver LiveAccessService. */
  @Sse('events/:id/access/live')
  @Header('X-Accel-Buffering', 'no')
  @Header('Cache-Control', 'no-cache, no-transform')
  liveAccess(@CurrentUser() u: AuthUser, @Param('id', uuid) id: string): Promise<Observable<MessageEvent>> {
    return this.live.stream(u, id);
  }

  // --------------------------------------------------------------- entradas
  @Get('events/:id/tickets')
  tickets(
    @CurrentUser() u: AuthUser,
    @Param('id', uuid) id: string,
    @Query('q') q?: string,
    @Query('status') status?: string,
    @Query('cursor') cursor?: string,
    @Query('limit') limit?: string,
  ) {
    const s = status && ['valid', 'used', 'refunded', 'voided'].includes(status) ? status : undefined;
    return this.ops.searchTickets(u, id, { q, status: s, cursor, limit: limit ? Number(limit) : undefined });
  }

  @HttpCode(200)
  @Post('tickets/:id/refund')
  refund(@CurrentUser() u: AuthUser, @Param('id', uuid) id: string, @Body() dto: ReasonDto, @Req() req: Request) {
    return this.ops.refundTicket(u, id, dto.reason, rid(req));
  }

  @HttpCode(200)
  @Post('tickets/:id/void')
  void(@CurrentUser() u: AuthUser, @Param('id', uuid) id: string, @Body() dto: ReasonDto, @Req() req: Request) {
    return this.ops.voidTicket(u, id, dto.reason, rid(req));
  }

  // --------------------------------------------------------------- incidentes y auditoría
  @Get('incidents')
  incidents(
    @CurrentUser() u: AuthUser,
    @Query('eventId') eventId?: string,
    @Query('kind') kind?: string,
    @Query('open') open?: string,
    @Query('cursor') cursor?: string,
    @Query('limit') limit?: string,
  ) {
    const k = kind && ['double_entry', 'invalid_signature', 'scanner_desync', 'purchase_spike', 'entry_after_revocation'].includes(kind) ? kind : undefined;
    const e = eventId && /^[0-9a-f-]{36}$/i.test(eventId) ? eventId : undefined;
    return this.ops.incidents(u, { eventId: e, kind: k, open: open === 'true' || open === 'false' ? open : undefined, cursor, limit: limit ? Number(limit) : undefined });
  }

  @HttpCode(200)
  @Post('incidents/:id/resolve')
  resolve(@CurrentUser() u: AuthUser, @Param('id', uuid) id: string, @Body() dto: ResolveIncidentDto, @Req() req: Request) {
    return this.ops.resolveIncident(u, id, dto.note, rid(req));
  }

  @Get('audit')
  audit(@CurrentUser() u: AuthUser, @Query('eventId') eventId?: string, @Query('cursor') cursor?: string, @Query('limit') limit?: string) {
    const e = eventId && /^[0-9a-f-]{36}$/i.test(eventId) ? eventId : undefined;
    return this.ops.auditLog(u, { eventId: e, cursor, limit: limit ? Number(limit) : undefined });
  }
}
