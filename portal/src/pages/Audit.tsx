import { useState } from 'react';
import { dt } from '../api';
import { useResource } from '../hooks';
import { Empty, ErrorBox, Loading } from '../ui';

export function AuditPage() {
  const [cursor, setCursor] = useState<string | null>(null);
  const [prev, setPrev] = useState<any[]>([]);
  const { data, error, loading, reload } = useResource<any>(`/admin/audit${cursor ? `?cursor=${cursor}` : ''}`);
  const rows = [...prev, ...(data?.items ?? [])];
  return (
    <section className="stack">
      <h1>Auditoría</h1>
      <p className="muted small">Registro de solo inserción: la base de datos impide modificar o borrar entradas (trigger + permisos del rol de la aplicación).</p>
      <ErrorBox error={error} onRetry={reload} />
      {loading && !rows.length ? <Loading /> : !rows.length ? <Empty>Sin acciones registradas.</Empty> : (
        <table className="table">
          <thead><tr><th>#</th><th>Fecha</th><th>Actor</th><th>Acción</th><th>Entidad</th><th>Detalle</th></tr></thead>
          <tbody>
            {rows.map((a: any) => (
              <tr key={a.id}>
                <td className="mono small">{a.id}</td>
                <td>{dt(a.createdAt)}</td>
                <td>{a.actor.email}<div className="small muted">{a.actor.role}</div></td>
                <td><strong>{a.action}</strong></td>
                <td className="small">{a.entityType} <span className="mono">{a.entityId?.slice(0, 8)}</span></td>
                <td><code className="small">{JSON.stringify(a.details)}</code></td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {data?.nextCursor && <button className="secondary" onClick={() => { setPrev(rows); setCursor(data.nextCursor); }}>Cargar más</button>}
    </section>
  );
}
