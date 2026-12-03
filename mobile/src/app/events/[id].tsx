import { router, useLocalSearchParams } from 'expo-router';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Pressable, ScrollView, View } from 'react-native';
import { Button, Card, ErrorView, Loading, PHASE, Screen, T, useTheme } from '../../components/ui';
import { api, money, newIdempotencyKey, when } from '../../lib/api';

export default function EventDetail() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const t = useTheme();
  const [ev, setEv] = useState<any>(null);
  const [error, setError] = useState<unknown>(null);
  const [zoneId, setZoneId] = useState<string | null>(null);
  const [qty, setQty] = useState(1);
  const [busy, setBusy] = useState(false);
  const [reserveError, setReserveError] = useState<unknown>(null);
  const [joined, setJoined] = useState(false);
  // Una clave por intento de compra: si el usuario toca dos veces o se reintenta por
  // timeout, el servidor devuelve la MISMA reserva. Cambia solo si cambia la selección.
  const keyRef = useRef(newIdempotencyKey());

  const load = useCallback(async () => {
    try {
      setEv(await api(`/events/${id}`));
      setError(null);
    } catch (e) {
      setError(e);
    }
  }, [id]);

  useEffect(() => {
    void load();
    const timer = setInterval(() => void load(), 5000); // disponibilidad casi en tiempo real
    return () => clearInterval(timer);
  }, [load]);

  async function reserve() {
    if (!zoneId) return;
    setBusy(true);
    setReserveError(null);
    try {
      const r = await api<{ reservation: { id: string } }>('/reservations', { method: 'POST', body: { zoneId, quantity: qty }, idempotencyKey: keyRef.current });
      keyRef.current = newIdempotencyKey();
      router.push(`/checkout/${r.reservation.id}`);
    } catch (e) {
      setReserveError(e);
    } finally {
      setBusy(false);
    }
  }

  async function joinWaitlist() {
    if (!zoneId) return;
    setBusy(true);
    setReserveError(null);
    try {
      await api(`/zones/${zoneId}/waitlist`, { method: 'POST', body: { quantity: qty } });
      setJoined(true);
      router.push('/waitlist');
    } catch (e) {
      setReserveError(e);
    } finally {
      setBusy(false);
    }
  }

  if (!ev) return <Screen>{error ? <ErrorView error={error} onRetry={load} /> : <Loading />}</Screen>;
  const zone = ev.zones.find((z: any) => z.id === zoneId);
  // Sin cupo suficiente, o con cola: el cupo que se libere es de quien ya espera.
  const waitlistMode = !!zone && (zone.waiting > 0 || zone.available < qty);
  return (
    <Screen>
      <ScrollView contentContainerStyle={{ gap: 12, paddingBottom: 32 }}>
        <T size={22} bold>{ev.name}</T>
        <T muted>{when(ev.startsAt)} · {ev.venue}</T>
        {ev.description ? <T>{ev.description}</T> : null}
        <T muted size={13}>Máximo {ev.maxTicketsPerUser} entradas por cuenta. Reembolsos hasta {when(ev.refundDeadline)}.</T>
        {ev.salesState === 'upcoming' && ev.salesOpenAt ? (
          <Card style={{ borderColor: t.warn, borderWidth: 1 }}><T color={t.warn} bold>La venta abre el {when(ev.salesOpenAt)}</T></Card>
        ) : null}
        <T bold>Elige una zona</T>
        {ev.zones.map((z: any) => {
          const selected = z.id === zoneId;
          // Agotada pero en venta: se puede elegir para unirse a la lista de espera.
          const disabled = !z.currentPhase;
          return (
            <Pressable key={z.id} disabled={disabled} onPress={() => { setZoneId(z.id); setQty(1); setJoined(false); keyRef.current = newIdempotencyKey(); }}>
              <Card style={{ borderColor: selected ? t.accent : t.border, borderWidth: selected ? 2 : 1, opacity: disabled ? 0.5 : 1 }}>
                <View style={{ flexDirection: 'row', justifyContent: 'space-between' }}>
                  <T bold>{z.name}</T>
                  <T bold>{z.currentPhase ? money(z.currentPhase.priceCents) : '—'}</T>
                </View>
                <T muted size={13}>
                  {z.currentPhase ? PHASE[z.currentPhase.kind] : 'Sin fase vigente'} · {z.available && !z.waiting ? `${z.available} de ${z.capacity} disponibles` : 'Agotada'}
                </T>
                {z.waiting ? <T muted size={13}>{z.waiting} {z.waiting === 1 ? 'persona' : 'personas'} en lista de espera</T> : null}
              </Card>
            </Pressable>
          );
        })}
        {zone ? (
          <Card style={{ gap: 10 }}>
            <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
              <T>Cantidad</T>
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 16 }}>
                <Button title="−" kind="secondary" onPress={() => { setQty(Math.max(1, qty - 1)); keyRef.current = newIdempotencyKey(); }} />
                <T bold size={18}>{qty}</T>
                <Button title="+" kind="secondary" onPress={() => { setQty(Math.min(ev.maxTicketsPerUser, waitlistMode ? 10 : zone.available, 10, qty + 1)); keyRef.current = newIdempotencyKey(); }} />
              </View>
            </View>
            <T muted size={13}>Total estimado: {money(zone.currentPhase.priceCents * qty)}. El precio final lo fija el servidor al reservar.</T>
            <ErrorView error={reserveError} />
            {waitlistMode ? (
              <>
                <T muted size={13}>No hay cupo ahora. Si se libera, te reservamos las entradas en orden de llegada y te avisamos en "Lista de espera" para que pagues.</T>
                <Button title={joined ? 'Ya estás en la lista' : 'Unirme a la lista de espera'} testID="join-waitlist" onPress={joinWaitlist} loading={busy} disabled={joined} />
              </>
            ) : (
              <Button title="Reservar" testID="reserve" onPress={reserve} loading={busy} />
            )}
          </Card>
        ) : null}
      </ScrollView>
    </Screen>
  );
}
