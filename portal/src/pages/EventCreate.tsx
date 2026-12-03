import { FormEvent, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { api, ApiError } from '../api';
import { ErrorBox, PHASE } from '../ui';

type Kind = 'presale' | 'general' | 'box_office';
interface PhaseForm { kind: Kind; price: string; startsAt: string; endsAt: string }
interface ZoneForm { name: string; capacity: string; phases: PhaseForm[] }
interface GateForm { name: string; zoneNames: string[] }

/** datetime-local (hora local del navegador) <-> ISO UTC */
const local = (d: Date) => new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
const toIso = (v: string) => new Date(v).toISOString();
const days = (n: number) => new Date(Date.now() + n * 86400000);

function defaultPhases(): PhaseForm[] {
  return [
    { kind: 'presale', price: '30.00', startsAt: local(days(0)), endsAt: local(days(7)) },
    { kind: 'general', price: '40.00', startsAt: local(days(7)), endsAt: local(days(29)) },
    { kind: 'box_office', price: '50.00', startsAt: local(days(29)), endsAt: local(days(30.5)) },
  ];
}

/** Convierte "40.50" a 4050 centésimos sin pasar por coma flotante. */
function toCents(v: string): number {
  const m = v.trim().match(/^(\d+)(?:[.,](\d{1,2}))?$/);
  if (!m) throw new ApiError(400, 'INVALID_PRICE', `Precio inválido: ${v}`);
  return Number(m[1]) * 100 + Number((m[2] ?? '0').padEnd(2, '0'));
}

export function EventCreatePage() {
  const nav = useNavigate();
  const [name, setName] = useState('');
  const [venue, setVenue] = useState('');
  const [description, setDescription] = useState('');
  const [startsAt, setStartsAt] = useState(local(days(30)));
  const [endsAt, setEndsAt] = useState(local(days(30.25)));
  const [refundDeadline, setRefundDeadline] = useState(local(days(28)));
  const [maxPerUser, setMaxPerUser] = useState('6');
  const [zones, setZones] = useState<ZoneForm[]>([{ name: 'General', capacity: '500', phases: defaultPhases() }]);
  const [gates, setGates] = useState<GateForm[]>([{ name: 'Puerta principal', zoneNames: [] }]);
  const [error, setError] = useState<ApiError | null>(null);
  const [busy, setBusy] = useState(false);

  const updZone = (i: number, z: Partial<ZoneForm>) => setZones(zones.map((x, j) => (j === i ? { ...x, ...z } : x)));
  const updPhase = (zi: number, pi: number, p: Partial<PhaseForm>) =>
    updZone(zi, { phases: zones[zi].phases.map((x, j) => (j === pi ? { ...x, ...p } : x)) });
  const updGate = (i: number, g: Partial<GateForm>) => setGates(gates.map((x, j) => (j === i ? { ...x, ...g } : x)));

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const body = {
        name, venue, description,
        startsAt: toIso(startsAt), endsAt: toIso(endsAt), refundDeadline: toIso(refundDeadline),
        maxTicketsPerUser: Number(maxPerUser),
        zones: zones.map((z) => ({
          name: z.name,
          capacity: Number(z.capacity),
          phases: z.phases.map((p) => ({ kind: p.kind, priceCents: toCents(p.price), startsAt: toIso(p.startsAt), endsAt: toIso(p.endsAt) })),
        })),
        gates: gates.filter((g) => g.name.trim()).map((g) => ({ name: g.name, zoneNames: g.zoneNames })),
      };
      const ev = await api<{ id: string }>('/admin/events', { method: 'POST', body });
      nav(`/events/${ev.id}`);
    } catch (err) {
      setError(err instanceof ApiError ? err : new ApiError(0, 'ERROR', String(err)));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section>
      <h1>Crear evento</h1>
      <form onSubmit={submit} className="stack">
        <div className="card grid2">
          <label>Nombre<input value={name} onChange={(e) => setName(e.target.value)} required minLength={2} /></label>
          <label>Lugar<input value={venue} onChange={(e) => setVenue(e.target.value)} /></label>
          <label>Inicio<input type="datetime-local" value={startsAt} onChange={(e) => setStartsAt(e.target.value)} required /></label>
          <label>Fin<input type="datetime-local" value={endsAt} onChange={(e) => setEndsAt(e.target.value)} required /></label>
          <label>Reembolsos hasta<input type="datetime-local" value={refundDeadline} onChange={(e) => setRefundDeadline(e.target.value)} required /></label>
          <label>Máximo de entradas por cuenta<input type="number" min={1} max={50} value={maxPerUser} onChange={(e) => setMaxPerUser(e.target.value)} required /></label>
          <label className="span2">Descripción<textarea value={description} onChange={(e) => setDescription(e.target.value)} rows={2} /></label>
        </div>

        <h2>Zonas, aforo y fases de precio</h2>
        {zones.map((z, zi) => (
          <div className="card" key={zi}>
            <div className="row">
              <label>Zona<input value={z.name} onChange={(e) => updZone(zi, { name: e.target.value })} required /></label>
              <label>Aforo<input type="number" min={0} value={z.capacity} onChange={(e) => updZone(zi, { capacity: e.target.value })} required /></label>
              <button type="button" className="link danger" onClick={() => setZones(zones.filter((_, j) => j !== zi))} disabled={zones.length === 1}>
                Quitar zona
              </button>
            </div>
            <table className="table compact">
              <thead><tr><th>Fase</th><th>Precio (USD)</th><th>Desde</th><th>Hasta</th><th /></tr></thead>
              <tbody>
                {z.phases.map((p, pi) => (
                  <tr key={pi}>
                    <td>
                      <select value={p.kind} onChange={(e) => updPhase(zi, pi, { kind: e.target.value as Kind })}>
                        {Object.entries(PHASE).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
                      </select>
                    </td>
                    <td><input value={p.price} onChange={(e) => updPhase(zi, pi, { price: e.target.value })} inputMode="decimal" required /></td>
                    <td><input type="datetime-local" value={p.startsAt} onChange={(e) => updPhase(zi, pi, { startsAt: e.target.value })} required /></td>
                    <td><input type="datetime-local" value={p.endsAt} onChange={(e) => updPhase(zi, pi, { endsAt: e.target.value })} required /></td>
                    <td><button type="button" className="link danger" onClick={() => updZone(zi, { phases: z.phases.filter((_, j) => j !== pi) })}>×</button></td>
                  </tr>
                ))}
              </tbody>
            </table>
            <button type="button" className="link" onClick={() => updZone(zi, { phases: [...z.phases, { kind: 'general', price: '0.00', startsAt: local(days(0)), endsAt: local(days(1)) }] })}>
              + Agregar fase
            </button>
          </div>
        ))}
        <button type="button" className="secondary" onClick={() => setZones([...zones, { name: `Zona ${zones.length + 1}`, capacity: '100', phases: defaultPhases() }])}>
          + Agregar zona
        </button>

        <h2>Puertas</h2>
        <div className="card">
          {gates.map((g, gi) => (
            <div className="row" key={gi}>
              <label>Puerta<input value={g.name} onChange={(e) => updGate(gi, { name: e.target.value })} /></label>
              <div className="checks">
                <span className="muted small">Admite (vacío = todas):</span>
                {zones.map((z) => (
                  <label key={z.name} className="inline">
                    <input
                      type="checkbox"
                      checked={g.zoneNames.includes(z.name)}
                      onChange={(e) => updGate(gi, { zoneNames: e.target.checked ? [...g.zoneNames, z.name] : g.zoneNames.filter((n) => n !== z.name) })}
                    />
                    {z.name}
                  </label>
                ))}
              </div>
              <button type="button" className="link danger" onClick={() => setGates(gates.filter((_, j) => j !== gi))}>Quitar</button>
            </div>
          ))}
          <button type="button" className="link" onClick={() => setGates([...gates, { name: '', zoneNames: [] }])}>+ Agregar puerta</button>
        </div>
        <p className="muted small">El staff se asigna desde la ficha del evento, una vez creado.</p>

        <ErrorBox error={error} />
        <div>
          <button className="primary" disabled={busy}>{busy ? 'Creando…' : 'Crear evento'}</button>
        </div>
      </form>
    </section>
  );
}
