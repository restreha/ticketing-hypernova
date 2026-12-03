import { FormEvent, useState } from 'react';
import { Link, NavLink, Navigate, Route, Routes, useParams } from 'react-router-dom';
import { ago, api, ApiError, dt, money } from '../api';
import { useLiveAccess, useResource } from '../hooks';
import { Badge, CapacityBar, Empty, ErrorBox, Loading, PHASE, Stat, TICKET_STATUS } from '../ui';

export function EventDetailPage() {
  const { id } = useParams();
  const { data: ev, error, reload } = useResource<any>(`/admin/events/${id}`);
  if (error) return <ErrorBox error={error} onRetry={reload} />;
  if (!ev) return <Loading />;
  return (
    <section>
      <div className="page-head">
        <div>
          <Link to="/events" className="small">← Eventos</Link>
          <h1>{ev.name}</h1>
          <div className="muted">
            {ev.venue} · {dt(ev.startsAt)} → {dt(ev.endsAt)} · reembolsos hasta {dt(ev.refundDeadline)} · máx. {ev.maxTicketsPerUser} por cuenta
          </div>
        </div>
        <Badge kind={ev.status}>{({ published: 'publicado', draft: 'borrador', cancelled: 'cancelado' } as Record<string, string>)[ev.status] ?? ev.status}</Badge>
      </div>
      <nav className="tabs">
        <NavLink to={`/events/${ev.id}/sales`}>Ventas</NavLink>
        <NavLink to={`/events/${ev.id}/tickets`}>Entradas</NavLink>
        <NavLink to={`/events/${ev.id}/access`}>Accesos</NavLink>
        <NavLink to={`/events/${ev.id}/config`}>Configuración</NavLink>
      </nav>
      <Routes>
        <Route index element={<Navigate to={`/events/${ev.id}/sales`} replace />} />
        <Route path="sales" element={<SalesTab id={ev.id} />} />
        <Route path="tickets" element={<TicketsTab id={ev.id} />} />
        <Route path="access" element={<AccessTab id={ev.id} />} />
        <Route path="config" element={<ConfigTab ev={ev} reload={reload} />} />
      </Routes>
    </section>
  );
}

// ------------------------------------------------------------------- Ventas
function SalesTab({ id }: { id: string }) {
  const { data, error, reload } = useResource<any>(`/admin/events/${id}/sales`, 2000);
  if (!data) return error ? <ErrorBox error={error} onRetry={reload} /> : <Loading />;
  // 60 casillas fijas (una por minuto) para que una sola ráfaga no ocupe todo el ancho.
  const byMinute = new Map<number, number>(data.reservationsPerMinute.map((r: any) => [new Date(r.minute).getTime(), r.quantity]));
  const lastMinute = Math.floor(Date.now() / 60_000) * 60_000;
  const minutes = Array.from({ length: 60 }, (_, i) => { const t = lastMinute - (59 - i) * 60_000; return { minute: t, quantity: byMinute.get(t) ?? 0 }; });
  const maxQ = Math.max(1, ...minutes.map((r) => r.quantity));
  const totalQ = minutes.reduce((a, r) => a + r.quantity, 0);
  return (
    <div className="stack">
      <div className="stats">
        <Stat label="Vendidas" value={data.totals.sold} />
        <Stat label="Reservadas vigentes" value={data.totals.reserved} />
        <Stat label="Disponibles" value={data.totals.available} hint={`de ${data.totals.capacity}`} />
        <Stat label="Ingresos netos" value={money(data.revenue.netCents)} hint={`${money(data.revenue.grossCents)} brutos · ${money(data.revenue.refundedCents)} reembolsados`} />
      </div>
      <div className="card">
        <h3>Por zona <span className="muted small">(se actualiza cada 2 s · {new Date(data.generatedAt).toLocaleTimeString('es-PA')})</span></h3>
        <table className="table">
          <thead><tr><th>Zona</th><th>Aforo</th><th>Vendidas</th><th>Reservadas</th><th>Disponibles</th><th>En espera</th><th style={{ width: '35%' }} /></tr></thead>
          <tbody>
            {data.zones.map((z: any) => (
              <tr key={z.id}>
                <td>{z.name}</td><td>{z.capacity}</td><td>{z.sold}</td><td>{z.reserved}</td><td><strong>{z.available}</strong></td><td>{z.waiting ? <Badge kind="warn">{z.waiting}</Badge> : 0}</td>
                <td><CapacityBar capacity={z.capacity} sold={z.sold} reserved={z.reserved} /></td>
              </tr>
            ))}
          </tbody>
        </table>
        <div className="legend small"><span className="dot sold" /> vendidas <span className="dot reserved" /> reservadas <span className="dot free" /> disponibles</div>
      </div>
      <div className="card">
        <h3>Entradas reservadas por minuto (última hora)</h3>
        {data.reservationsPerMinute.length === 0 ? (
          <Empty>Sin reservas en la última hora.</Empty>
        ) : (
          <>
          <div className="spark">
            {minutes.map((r) => (
              <div key={r.minute} className={r.quantity ? 'spark-bar' : 'spark-bar spark-empty'} style={{ height: r.quantity ? `${(r.quantity / maxQ) * 100}%` : undefined }} title={`${new Date(r.minute).toLocaleTimeString('es-PA')}: ${r.quantity}`} />
            ))}
          </div>
          <div className="small muted spark-axis"><span>hace 60 min</span><span>{totalQ} en la última hora · máx. {maxQ}/min</span><span>ahora</span></div>
          </>
        )}
        <div className="small muted">Estados de entradas: {Object.entries(data.ticketsByStatus).map(([k, v]) => `${TICKET_STATUS[k] ?? k}: ${v}`).join(' · ') || '—'}</div>
      </div>
    </div>
  );
}

// ------------------------------------------------------------------- Entradas
function TicketsTab({ id }: { id: string }) {
  const [q, setQ] = useState('');
  const [status, setStatus] = useState('');
  const [query, setQuery] = useState({ q: '', status: '' });
  const [pages, setPages] = useState<any[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const path = `/admin/events/${id}/tickets?q=${encodeURIComponent(query.q)}&status=${query.status}${cursor ? `&cursor=${cursor}` : ''}`;
  const { data, error, loading, reload } = useResource<any>(path);
  const [action, setAction] = useState<{ ticket: any; kind: 'refund' | 'void' } | null>(null);

  const rows = [...pages, ...(data?.items ?? [])];
  return (
    <div className="stack">
      <form className="row" onSubmit={(e) => { e.preventDefault(); setPages([]); setCursor(null); setQuery({ q, status }); }}>
        <input placeholder="Buscar por correo, nombre, id o #id del dataset (ej. #5)" value={q} onChange={(e) => setQ(e.target.value)} style={{ flex: 1 }} />
        <select value={status} onChange={(e) => setStatus(e.target.value)}>
          <option value="">Todos los estados</option>
          {Object.entries(TICKET_STATUS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
        </select>
        <button className="secondary">Buscar</button>
      </form>
      <ErrorBox error={error} onRetry={reload} />
      {loading && !rows.length ? <Loading /> : !rows.length ? <Empty>No hay entradas que coincidan.</Empty> : (
        <table className="table">
          <thead><tr><th>Entrada</th><th>Zona</th><th>Dueño</th><th>Comprador</th><th>Precio</th><th>Estado</th><th /></tr></thead>
          <tbody>
            {rows.map((t: any) => (
              <tr key={t.id}>
                <td className="mono small">{t.ref ? <b>#{t.ref} </b> : null}{t.id.slice(0, 8)}… <span className="muted">v{t.version}</span></td>
                <td>{t.zone}</td>
                <td>{t.owner.name}<div className="small muted">{t.owner.email}</div></td>
                <td className="small">{t.purchaser.email}</td>
                <td>{money(t.priceCents)}</td>
                <td><Badge kind={t.status}>{TICKET_STATUS[t.status]}</Badge>{t.usedAt && <div className="small muted">{dt(t.usedAt)}</div>}</td>
                <td className="actions">
                  {t.status === 'valid' && (
                    <>
                      <button className="link" onClick={() => setAction({ ticket: t, kind: 'refund' })}>Reembolsar</button>
                      <button className="link danger" onClick={() => setAction({ ticket: t, kind: 'void' })}>Anular</button>
                    </>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {data?.nextCursor && (
        <button className="secondary" onClick={() => { setPages(rows); setCursor(data.nextCursor); }}>Cargar más</button>
      )}
      {action && (
        <ReasonDialog
          title={action.kind === 'refund' ? `Reembolsar entrada (${money(action.ticket.priceCents)})` : 'Anular entrada'}
          help={action.kind === 'refund' ? 'Devuelve el dinero, libera el cupo y revoca el código en los escáneres.' : 'Sin devolución de dinero. Libera el cupo y revoca el código.'}
          onCancel={() => setAction(null)}
          onConfirm={async (reason) => {
            await api(`/admin/tickets/${action.ticket.id}/${action.kind}`, { method: 'POST', body: { reason } });
            setAction(null);
            setPages([]);
            setCursor(null);
            await reload();
          }}
        />
      )}
    </div>
  );
}

function ReasonDialog({ title, help, onCancel, onConfirm }: { title: string; help: string; onCancel: () => void; onConfirm: (reason: string) => Promise<void> }) {
  const [reason, setReason] = useState('');
  const [error, setError] = useState<ApiError | null>(null);
  const [busy, setBusy] = useState(false);
  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    try {
      await onConfirm(reason);
    } catch (err) {
      setError(err as ApiError);
      setBusy(false);
    }
  }
  return (
    <div className="modal-backdrop" onClick={onCancel}>
      <form className="card modal" onClick={(e) => e.stopPropagation()} onSubmit={submit}>
        <h3>{title}</h3>
        <p className="muted small">{help} Quedará en la auditoría con tu usuario y el motivo.</p>
        <label>Motivo<input value={reason} onChange={(e) => setReason(e.target.value)} required minLength={3} autoFocus /></label>
        <ErrorBox error={error} />
        <div className="row end">
          <button type="button" className="secondary" onClick={onCancel}>Cancelar</button>
          <button className="primary" disabled={busy}>{busy ? 'Procesando…' : 'Confirmar'}</button>
        </div>
      </form>
    </div>
  );
}

// ------------------------------------------------------------------- Accesos
const OUTCOME: Record<string, { label: string; kind: string }> = {
  entry: { label: 'Ingreso', kind: 'ok' },
  duplicate_entry: { label: 'Doble ingreso', kind: 'high' },
  entry_after_revocation: { label: 'Ingreso tras revocación', kind: 'high' },
  rejected: { label: 'Rechazado', kind: 'warn' },
};
const LOCAL: Record<string, string> = {
  valid: 'válida', already_used: 'ya usada', revoked: 'revocada', invalid_signature: 'firma inválida', expired_code: 'código vencido',
  wrong_event: 'otro evento', wrong_zone: 'otra zona', malformed: 'ilegible',
};
const MODE: Record<string, { label: string; kind: string }> = {
  live: { label: 'En vivo', kind: 'ok' },
  connecting: { label: 'Conectando…', kind: 'warn' },
  reconnecting: { label: 'Reconectando…', kind: 'warn' },
};

function AccessTab({ id }: { id: string }) {
  const { data, feed, mode, error } = useLiveAccess(id);
  if (!data) return error ? <ErrorBox error={error} /> : <Loading label="Conectando al panel en vivo…" />;
  const hours = [...new Set(data.byHour.map((h: any) => h.hour))] as string[];
  const gateName = Object.fromEntries(data.byGate.map((g: any) => [g.gateId, g.gate]));
  return (
    <div className="stack">
      <div className="row live-head">
        <span className={`live-dot live-${mode}`} />
        <Badge kind={MODE[mode].kind}>{MODE[mode].label}</Badge>
        <span className="small muted">Cada escaneo aparece aquí en cuanto la puerta sincroniza (Server-Sent Events). Estado al {new Date(data.generatedAt).toLocaleTimeString('es-PA')}.</span>
      </div>
      <div className="stats">
        <Stat label="Dentro del recinto" value={data.inside} hint={`de ${data.issued} entradas emitidas`} />
        <Stat label="Ingresos duplicados" value={data.byGate.reduce((a: number, g: any) => a + g.duplicates, 0)} hint="ver Incidentes" />
        <Stat label="Dispositivos" value={data.devices.length} />
      </div>
      <div className="card">
        <h3>Últimos escaneos</h3>
        {feed.length === 0 ? <Empty>Esperando escaneos. Aparecen aquí cuando cada puerta sincroniza.</Empty> : (
          <table className="table compact feed">
            <thead><tr><th>Hora del escaneo</th><th>Puerta</th><th>Entrada</th><th>En la puerta</th><th>Resultado</th></tr></thead>
            <tbody>
              {feed.map((s: any) => (
                <tr key={s.scanId} className={Date.now() - s.receivedAt < 4000 ? 'fresh' : undefined}>
                  <td>{new Date(s.scannedAt).toLocaleTimeString('es-PA')}</td>
                  <td>{gateName[s.gateId] ?? '—'}</td>
                  <td className="mono small">{s.ticketId ? `${s.ticketId.slice(0, 8)}…` : '—'}</td>
                  <td className="small">{LOCAL[s.localResult] ?? s.localResult}</td>
                  <td><Badge kind={OUTCOME[s.outcome]?.kind ?? 'warn'}>{OUTCOME[s.outcome]?.label ?? s.outcome}</Badge></td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
      <div className="card">
        <h3>Ingresos por puerta</h3>
        <table className="table">
          <thead><tr><th>Puerta</th><th>Ingresos</th><th>Duplicados</th><th>Rechazados</th></tr></thead>
          <tbody>{data.byGate.map((g: any) => <tr key={g.gateId}><td>{g.gate}</td><td>{g.entries}</td><td>{g.duplicates}</td><td>{g.rejected}</td></tr>)}</tbody>
        </table>
      </div>
      <div className="card">
        <h3>Ingresos por hora</h3>
        {hours.length === 0 ? <Empty>Aún no hay ingresos sincronizados.</Empty> : (
          <table className="table compact">
            <thead><tr><th>Hora</th>{data.byGate.map((g: any) => <th key={g.gateId}>{g.gate}</th>)}<th>Total</th></tr></thead>
            <tbody>
              {hours.map((h) => {
                const rows = data.byHour.filter((x: any) => x.hour === h);
                return (
                  <tr key={h}>
                    <td>{new Date(h).toLocaleString('es-PA', { dateStyle: 'short', timeStyle: 'short' })}</td>
                    {data.byGate.map((g: any) => <td key={g.gateId}>{rows.find((r: any) => r.gateId === g.gateId)?.entries ?? 0}</td>)}
                    <td><strong>{rows.reduce((a: number, r: any) => a + r.entries, 0)}</strong></td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>
      <div className="card">
        <h3>Dispositivos y última sincronización</h3>
        {data.devices.length === 0 ? <Empty>Ningún escáner abrió turno en este evento.</Empty> : (
          <table className="table">
            <thead><tr><th>Dispositivo</th><th>Puerta</th><th>Staff</th><th>Última sincronización</th><th>Pendientes</th><th>Revocaciones atrasadas</th><th>Escaneos</th></tr></thead>
            <tbody>
              {data.devices.map((d: any) => {
                const stale = !d.lastSyncAt || Date.now() - new Date(d.lastSyncAt).getTime() > 10 * 60_000;
                return (
                  <tr key={d.id}>
                    <td>{d.name}<div className="small muted">{d.platform}{d.shiftActive ? ' · turno activo' : ''}</div></td>
                    <td>{d.gate ?? gateName[d.gateId]}</td>
                    <td>{d.staff}</td>
                    <td><Badge kind={stale ? 'warn' : 'ok'}>{ago(d.lastSyncAt)}</Badge></td>
                    <td>{d.pendingReported}</td>
                    <td>{d.revocationLag}</td>
                    <td>{d.scans}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}

// ------------------------------------------------------------------- Configuración
function ConfigTab({ ev, reload }: { ev: any; reload: () => Promise<void> }) {
  const [error, setError] = useState<ApiError | null>(null);
  const run = async (fn: () => Promise<unknown>) => {
    setError(null);
    try {
      await fn();
      await reload();
    } catch (e) {
      setError(e as ApiError);
    }
  };
  const zoneName = Object.fromEntries(ev.zones.map((z: any) => [z.id, z.name]));
  return (
    <div className="stack">
      <ErrorBox error={error} />
      <div className="card">
        <h3>Zonas y fases de precio</h3>
        {ev.zones.map((z: any) => (
          <div key={z.id} className="zone">
            <div className="row">
              <strong>{z.name}</strong>
              <span className="muted small">aforo {z.capacity} · {z.sold} vendidas · {z.reserved} reservadas</span>
              <InlineNumber label="Nuevo aforo" onSave={(capacity) => run(() => api(`/admin/zones/${z.id}`, { method: 'PATCH', body: { capacity } }))} />
            </div>
            <table className="table compact">
              <thead><tr><th>Fase</th><th>Precio</th><th>Desde</th><th>Hasta</th><th /></tr></thead>
              <tbody>
                {z.phases.map((p: any) => (
                  <tr key={p.id}>
                    <td>{PHASE[p.kind]}</td><td>{money(p.priceCents)}</td><td>{dt(p.startsAt)}</td><td>{dt(p.endsAt)}</td>
                    <td><button className="link danger" onClick={() => run(() => api(`/admin/phases/${p.id}`, { method: 'DELETE' }))}>Eliminar</button></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ))}
        <AddZone onAdd={(name, capacity) => run(() => api(`/admin/events/${ev.id}/zones`, { method: 'POST', body: { name, capacity } }))} />
      </div>
      <div className="card">
        <h3>Puertas</h3>
        <ul>
          {ev.gates.map((g: any) => <li key={g.id}>{g.name} <span className="muted small">{g.zoneIds.length ? `solo ${g.zoneIds.map((z: string) => zoneName[z]).join(', ')}` : 'todas las zonas'}</span></li>)}
        </ul>
        <SingleInput placeholder="Nombre de la puerta" button="Agregar puerta" onSubmit={(name) => run(() => api(`/admin/events/${ev.id}/gates`, { method: 'POST', body: { name } }))} />
      </div>
      <div className="card">
        <h3>Staff asignado</h3>
        {ev.staff.length === 0 ? <Empty>Sin staff asignado.</Empty> : (
          <ul>
            {ev.staff.map((s: any) => (
              <li key={s.id}>{s.fullName} <span className="muted small">{s.email}</span> <button className="link danger" onClick={() => run(() => api(`/admin/events/${ev.id}/staff/${s.id}`, { method: 'DELETE' }))}>Quitar</button></li>
            ))}
          </ul>
        )}
        <SingleInput placeholder="correo del staff" type="email" button="Asignar" onSubmit={(email) => run(() => api(`/admin/events/${ev.id}/staff`, { method: 'POST', body: { email } }))} />
      </div>
      <div className="card row">
        <span>Estado del evento:</span>
        {['published', 'draft', 'cancelled'].map((s) => (
          <button key={s} className={ev.status === s ? 'primary' : 'secondary'} onClick={() => run(() => api(`/admin/events/${ev.id}`, { method: 'PATCH', body: { status: s } }))}>{s}</button>
        ))}
      </div>
    </div>
  );
}

function InlineNumber({ label, onSave }: { label: string; onSave: (n: number) => void }) {
  const [v, setV] = useState('');
  return (
    <form className="row" onSubmit={(e) => { e.preventDefault(); if (v) onSave(Number(v)); setV(''); }}>
      <input type="number" min={0} placeholder={label} value={v} onChange={(e) => setV(e.target.value)} style={{ width: 130 }} />
      <button className="secondary">Guardar</button>
    </form>
  );
}

function AddZone({ onAdd }: { onAdd: (name: string, capacity: number) => void }) {
  const [name, setName] = useState('');
  const [cap, setCap] = useState('');
  return (
    <form className="row" onSubmit={(e) => { e.preventDefault(); onAdd(name, Number(cap)); setName(''); setCap(''); }}>
      <input placeholder="Nueva zona" value={name} onChange={(e) => setName(e.target.value)} required />
      <input type="number" min={0} placeholder="Aforo" value={cap} onChange={(e) => setCap(e.target.value)} required style={{ width: 110 }} />
      <button className="secondary">Agregar zona</button>
    </form>
  );
}

function SingleInput({ placeholder, button, type = 'text', onSubmit }: { placeholder: string; button: string; type?: string; onSubmit: (v: string) => void }) {
  const [v, setV] = useState('');
  return (
    <form className="row" onSubmit={(e) => { e.preventDefault(); onSubmit(v); setV(''); }}>
      <input type={type} placeholder={placeholder} value={v} onChange={(e) => setV(e.target.value)} required />
      <button className="secondary">{button}</button>
    </form>
  );
}
