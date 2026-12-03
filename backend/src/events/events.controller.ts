import { Controller, Get, Header, Param, ParseUUIDPipe, Query } from '@nestjs/common';
import { Public } from '../common/auth.decorators';
import { EventsService } from './events.service';

@Controller('events')
export class EventsController {
  constructor(private readonly events: EventsService) {}

  @Public()
  @Get()
  @Header('Cache-Control', 'public, max-age=1')
  list(@Query('cursor') cursor?: string, @Query('limit') limit?: string) {
    return this.events.list({ cursor, limit: limit ? Number(limit) : undefined });
  }

  @Public()
  @Get(':id')
  @Header('Cache-Control', 'public, max-age=1')
  detail(@Param('id', new ParseUUIDPipe()) id: string) {
    return this.events.detail(id);
  }
}
