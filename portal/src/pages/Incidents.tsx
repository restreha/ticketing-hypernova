import { useState } from 'react';
import { api, dt } from '../api';
import { useResource } from '../hooks';
import { Badge, Empty, ErrorBox, INCIDENT_KIND, Loading } from '../ui';

export function IncidentsPage() {
  const [kind, setKind] = useState('');
  const [open, setOpen] = useState('true');
  const [eventId, setEventId] = useState('');
  const events = useResource<{ items: { id: string; name: string }[] }>('/admin/events');
  const { data, error, loading, reload } = useResource<any>(`/admin/incidents?kind=${kind}&open=${open}&eventId=${eventId}`, 3000);

  return (
    <section className="stack">
      <h1>Incidentes</h1>
      <div className="row">
        <select value={eventId} onChange={(e) => setEventId(e.target.value)}>
          <option value="">Todos mis eventos</option>
          {events.data?.items.map((e) => <option key={e.id} value={e.id}>{e.name}</option>)}
        </select>
        <select value={kind} onChange={(e) => setKind(e.target.value)}>
          <option value="">Todos los tipos</option>
          {Object.entries(INCIDENT_KIND).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
        </select>
        <select value={open} onChange={(e) => setOpen(e.target.value)}>
          <option value="true">Abiertos</option>
          <option value="false">Resueltos</option>
          <option value="">Todos</option>
        </select>
      </div>
      <ErrorBox error={error} onRetry={reload} />
      {loading && !data ? <Loading /> : !data?.items.length ? <Empty>Sin incidentes con estos filtros.</Empty> : (
        <div className="stack">
          {data.items.map((i: any) => (
            <div key={i.id} className={`card incident sev-${i.severity}`}>
              <div className="row">
                <Badge kind={i.severity}>{({ high: 'alta', medium: 'media', low: 'baja' } as Record<string, string>)[i.severity] ?? i.severity}</Badge>
                <strong>{INCIDENT_KIND[i.kind] ?? i.kind}</strong>
                <span className="muted small">{i.eventName} · {dt(i.createdAt)}</span>
                <span style={{ flex: 1 }} />
                {i.resolvedAt ? (
                  <span className="small muted">resuelto {dt(i.resolvedAt)}</span>
                ) : (
                  <button className="secondary" onClick={async () => { await api(`/admin/incidents/${i.id}/resolve`, { method: 'POST', body: { note: 'revisado en portal' } }); await reload(); }}>
                    Marcar resuelto
                  </button>
                )}
              </div>
              <IncidentDetails i={i} />
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

function IncidentDetails({ i }: { i: any }) {
  const d = i.details ?? {};
  if (i.kind === 'double_entry') {
    return (
      <div className="small">
        Entrada <span className="mono">{i.ticketId?.slice(0, 8)}…</span> ingresó dos veces.
        <table className="table compact">
          <thead><tr><th /><th>Puerta</th><th>Dispositivo</th><th>Hora del escaneo</th></tr></thead>
          <tbody>
            <tr><td>1.º (vale)</td><td>{d.first?.gateName}</td><td>{d.first?.deviceName}</td><td>{dt(d.first?.scannedAt)}</td></tr>
            <tr><td>2.º (duplicado)</td><td>{d.second?.gateName}</td><td>{d.second?.deviceName}</td><td>{dt(d.second?.scannedAt)}</td></tr>
          </tbody>
        </table>
      </div>
    );
  }
  return <pre className="details">{JSON.stringify({ ticketId: i.ticketId, device: i.deviceName, ...d }, null, 2)}</pre>;
}
