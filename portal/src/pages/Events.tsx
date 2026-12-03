import { Link } from 'react-router-dom';
import { dt } from '../api';
import { useResource } from '../hooks';
import { Badge, CapacityBar, Empty, ErrorBox, Loading } from '../ui';

interface EventRow {
  id: string;
  name: string;
  venue: string;
  startsAt: string;
  status: string;
  salesState?: 'on_sale' | 'upcoming' | 'closed' | 'ended';
  code?: string | null;
  organizer: { name: string };
  capacity: number;
  sold: number;
  reserved: number;
}

const SALES_LABEL = { on_sale: 'En venta', upcoming: 'Próximo', closed: 'Venta cerrada', ended: 'Finalizado' } as const;
const SALES_KIND = { on_sale: 'ok', upcoming: 'warn', closed: 'draft', ended: 'used' } as const;

export function EventsPage() {
  const { data, error, loading, reload } = useResource<{ items: EventRow[] }>('/admin/events', 5000);
  return (
    <section>
      <div className="page-head">
        <h1>Eventos</h1>
        <Link className="button primary" to="/events/new">
          + Crear evento
        </Link>
      </div>
      <ErrorBox error={error} onRetry={reload} />
      {loading && !data ? (
        <Loading />
      ) : !data?.items.length ? (
        <Empty>Aún no tienes eventos. Crea el primero.</Empty>
      ) : (
        <table className="table">
          <thead>
            <tr>
              <th>Evento</th>
              <th>Fecha</th>
              <th>Organizador</th>
              <th>Estado</th>
              <th style={{ width: '28%' }}>Aforo</th>
            </tr>
          </thead>
          <tbody>
            {data.items.map((e) => (
              <tr key={e.id}>
                <td>
                  <Link to={`/events/${e.id}`}>{e.name}</Link>{e.code && <span className="muted small"> · {e.code}</span>}
                  <div className="muted small">{e.venue}</div>
                </td>
                <td>{dt(e.startsAt)}</td>
                <td>{e.organizer.name}</td>
                <td>
                  <Badge kind={SALES_KIND[e.salesState ?? 'closed']}>{SALES_LABEL[e.salesState ?? 'closed']}</Badge>
                  {e.status !== 'published' && <div className="small muted">{e.status}</div>}
                </td>
                <td>
                  <CapacityBar capacity={e.capacity} sold={e.sold} reserved={e.reserved} />
                  <div className="small muted">
                    {e.sold} vendidas · {e.reserved} reservadas · {e.capacity - e.sold - e.reserved} libres de {e.capacity}
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}
