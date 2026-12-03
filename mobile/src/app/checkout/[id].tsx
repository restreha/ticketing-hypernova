import { router, useLocalSearchParams } from 'expo-router';
import { useEffect, useRef, useState } from 'react';
import { ScrollView, View } from 'react-native';
import { Button, Card, ErrorView, Loading, PHASE, Screen, T, useTheme } from '../../components/ui';
import { api, ApiError, money, newIdempotencyKey, serverNowSec } from '../../lib/api';

const CARDS = [
  { token: 'tok_visa', label: 'Tarjeta de prueba (aprobada)' },
  { token: 'tok_declined', label: 'Tarjeta de prueba (rechazada)' },
];

export default function Checkout() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const t = useTheme();
  const [res, setRes] = useState<any>(null);
  const [error, setError] = useState<unknown>(null);
  const [now, setNow] = useState(serverNowSec());
  const [card, setCard] = useState('tok_visa');
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<any>(null);
  // La MISMA clave para todos los reintentos de este pago (doble toque, timeout, respuesta
  // perdida). Solo cambia si el usuario cambia de tarjeta tras un rechazo.
  const payKey = useRef(newIdempotencyKey());

  useEffect(() => {
    api(`/reservations/${id}`).then((r) => setRes(r.reservation), setError);
    const timer = setInterval(() => setNow(serverNowSec()), 1000);
    return () => clearInterval(timer);
  }, [id]);

  async function pay() {
    setBusy(true);
    setError(null);
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const r = await api('/reservations/' + id + '/pay', { method: 'POST', body: { paymentToken: card }, idempotencyKey: payKey.current, timeoutMs: 15000 });
        setResult(r);
        setBusy(false);
        return;
      } catch (e) {
        // Sin respuesta (timeout/red): reintentar con la misma clave es seguro.
        if (e instanceof ApiError && e.offline && attempt < 2) continue;
        if (e instanceof ApiError && e.code === 'PAYMENT_DECLINED') payKey.current = newIdempotencyKey();
        setError(e);
        break;
      }
    }
    setBusy(false);
  }

  async function cancel() {
    try {
      await api(`/reservations/${id}/cancel`, { method: 'POST' });
    } finally {
      router.back();
    }
  }

  if (result) {
    return (
      <Screen style={{ justifyContent: 'center' }}>
        <Card style={{ gap: 10 }}>
          <T size={22} bold color={t.ok}>¡Pago aprobado!</T>
          <T>Se cobró {money(result.payment.amountCents)} y se emitieron {result.tickets.length} entrada(s).</T>
          {result.payment.outcome === 'issued_late' ? <T muted size={13}>La reserva había vencido, pero aún había cupo y se emitió igual.</T> : null}
          <Button title="Ver mi billetera" onPress={() => router.replace('/wallet')} />
        </Card>
      </Screen>
    );
  }
  if (!res) return <Screen>{error ? <ErrorView error={error} /> : <Loading />}</Screen>;

  const left = Math.max(0, Math.floor(new Date(res.expiresAt).getTime() / 1000) - now);
  const mm = String(Math.floor(left / 60)).padStart(2, '0');
  const ss = String(left % 60).padStart(2, '0');
  const expired = left === 0;
  return (
    <Screen>
      <ScrollView contentContainerStyle={{ gap: 12 }}>
        <Card style={{ alignItems: 'center', gap: 4 }}>
          <T muted>{expired ? 'La reserva venció' : 'Tu cupo está reservado por'}</T>
          <T size={44} bold color={expired ? t.danger : left < 60 ? t.warn : t.text}>{mm}:{ss}</T>
          <T muted size={12}>Si no pagas a tiempo, el cupo vuelve a la venta.</T>
        </Card>
        <Card style={{ gap: 6 }}>
          <T bold>Resumen</T>
          <T>{res.quantity} × {money(res.unitPriceCents)} ({PHASE[res.phase]})</T>
          <T size={20} bold>Total {money(res.totalCents)}</T>
          <T muted size={12}>Precio fijado al reservar. El servidor ignora cualquier monto enviado por la app.</T>
        </Card>
        <Card style={{ gap: 8 }}>
          <T bold>Pago (simulado)</T>
          {CARDS.map((c) => (
            <Button key={c.token} title={`${card === c.token ? '● ' : '○ '}${c.label}`} kind="secondary" onPress={() => { setCard(c.token); payKey.current = newIdempotencyKey(); }} />
          ))}
        </Card>
        <ErrorView error={error} />
        {expired ? <T muted size={13}>Puedes intentar pagar igual: si aún hay cupo se emite; si no, el cobro se reembolsa automáticamente.</T> : null}
        <View style={{ gap: 8 }}>
          <Button title={`Pagar ${money(res.totalCents)}`} onPress={pay} loading={busy} />
          <Button title="Cancelar reserva" kind="secondary" onPress={cancel} disabled={busy} />
        </View>
      </ScrollView>
    </Screen>
  );
}
