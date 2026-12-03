import { Injectable } from '@nestjs/common';
import { Queryable } from '../db/db.service';
import { AuthUser } from '../common/auth.decorators';

export interface AuditEntry {
  action: string;
  entityType: string;
  entityId?: string;
  eventId?: string | null;
  details?: Record<string, unknown>;
}

/**
 * Escribe en audit_log usando el MISMO cliente de la transacción de negocio: si la
 * acción se revierte, su registro de auditoría también; si se confirma, el registro
 * queda y ya no se puede modificar (trigger + permisos del rol de la app).
 */
@Injectable()
export class AuditService {
  async record(client: Queryable, actor: AuthUser | null, entry: AuditEntry, requestId?: string) {
    await client.query(
      `INSERT INTO audit_log (actor_id, actor_role, action, entity_type, entity_id, event_id, details, request_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [actor?.id ?? null, actor?.role ?? null, entry.action, entry.entityType, entry.entityId ?? null, entry.eventId ?? null, JSON.stringify(entry.details ?? {}), requestId ?? null],
    );
  }
}
