import { Injectable } from '@nestjs/common';
import { AuthUser } from '../common/auth.decorators';
import { Errors } from '../common/errors';
import { DbService, Queryable } from '../db/db.service';

/**
 * Autorización por evento, SIEMPRE en el servidor:
 *  - admin: todo
 *  - organizer: solo eventos donde events.organizer_id = su id
 *  - staff: solo eventos a los que fue asignado (event_staff)
 * Un evento ajeno responde 404 (no revelamos que existe).
 */
@Injectable()
export class EventAccessService {
  constructor(private readonly db: DbService) {}

  async assertCanManage(user: AuthUser, eventId: string, q: Queryable = this.db.pool) {
    if (user.role === 'admin') {
      const e = (await q.query(`SELECT id FROM events WHERE id = $1`, [eventId])).rows[0];
      if (!e) throw Errors.notFound('El evento');
      return;
    }
    if (user.role !== 'organizer') throw Errors.forbidden();
    const e = (await q.query(`SELECT id FROM events WHERE id = $1 AND organizer_id = $2`, [eventId, user.id])).rows[0];
    if (!e) throw Errors.notFound('El evento');
  }

  async assertCanScan(user: AuthUser, eventId: string, q: Queryable = this.db.pool) {
    if (user.role === 'admin' || user.role === 'organizer') return this.assertCanManage(user, eventId, q);
    if (user.role !== 'staff') throw Errors.forbidden();
    const r = (await q.query(`SELECT 1 FROM event_staff WHERE event_id = $1 AND user_id = $2`, [eventId, user.id])).rows[0];
    if (!r) throw Errors.notFound('El evento');
  }
}
