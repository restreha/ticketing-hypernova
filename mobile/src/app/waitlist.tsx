import { router } from 'expo-router';
import { useCallback, useEffect, useState } from 'react';
import { FlatList, RefreshControl, View } from 'react-native';
import { Button, Card, Empty, ErrorView, Loading, Pill, Screen, T, useTheme } from '../components/ui';
import { api, money, serverNowSec } from '../lib/api';

const STATUS: Record<string, string> = { waiting: 'En espera', offered: 'Cupo asignado', cancelled: 'Saliste', skipped: 'No aplicó' };
const SKIP: Record<string, string> = {
  TICKET_LIMIT_REACHED: 'ya tenías el máximo de entradas por cuenta',
  EVENT_CLOSED: 'el evento terminó',
  SALES_CLOSED: 'la venta de la zona cerró',
  NOT_FOUND: 'la zona ya no está disponible',
};

/**
 * Lista de espera: posición en la cola y, cuando se libera cupo, la reserva que el servidor
 * creó para la persona, con su cuenta regresiva para pagar. Se refresca cada 5 s.
 */
export default function Waitlist() {
  const t = useTheme();
  const [items, setItems] = useState<any[] | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [now, setNow] = useState(serverNowSec());

  const load = useCallback(async () => {
    try {
      setItems((await api('/me/waitlist')).items);
      setError(null);
    } catch (e) {
      setError(e);
      setItems((cur) => cur ?? []);
    } finally {
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    void load();
    const poll = setInterval(() => void load(), 5000);
    const tick = setInterval(() => setNow(serverNowSec()), 1000);
    return () => {
      clearInterval(poll);
      clearInterval(tick);
    };
  }, [load]);

  async function leave(id: string) {
    try {
      await api(`/waitlist/${id}/leave`, { method: 'POST' });
      await load();
    } catch (e) {
      setError(e);
    }
  }

  if (!items) return <Screen><Loading /></Screen>;
  return (
    <Screen>
      {error ? <ErrorView error={error} onRetry={load} /> : null}
      <FlatList
        data={items}
        keyExtractor={(x) => x.id}
        contentContainerStyle={{ gap: 10, paddingBottom: 24 }}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => { setRefreshing(true); void load(); }} />}
        ListEmptyComponent={<Empty title="No estás en ninguna lista de espera" hint="Si una zona está agotada, puedes unirte desde el evento." />}
        renderItem={({ item }) => {
          const offer = item.offer;
          const left = offer ? Math.max(0, Math.floor(new Date(offer.expiresAt).getTime() / 1000) - now) : 0;
          const payable = item.status === 'offered' && offer?.status === 'active' && left > 0;
          return (
            <Card style={{ gap: 6 }}>
              <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' }}>
                <T bold size={16}>{item.eventName}</T>
                <Pill label={STATUS[item.status] ?? item.status} color={item.status === 'offered' ? t.ok : item.status === 'waiting' ? t.warn : t.muted} />
              </View>
              <T muted>{item.zoneName} · {item.quantity} {item.quantity === 1 ? 'entrada' : 'entradas'}</T>
              {item.status === 'waiting' ? (
                <>
                  <T>Posición en la cola: <T bold>{item.position}</T></T>
                  <Button title="Salir de la lista" kind="secondary" onPress={() => leave(item.id)} />
                </>
              ) : null}
              {payable ? (
                <>
                  <T color={t.ok} bold>Se liberó cupo y lo reservamos para ti: {money(offer.totalCents)}</T>
                  <T muted size={13}>Paga antes de {Math.floor(left / 60)}:{String(left % 60).padStart(2, '0')} o pasa al siguiente de la lista.</T>
                  <Button title="Pagar ahora" testID="pay-offer" onPress={() => router.push(`/checkout/${offer.reservationId}`)} />
                </>
              ) : null}
              {item.status === 'offered' && offer?.status === 'paid' ? <T color={t.ok}>Pagada. La entrada ya está en tu billetera.</T> : null}
              {item.status === 'offered' && offer && (offer.status === 'expired' || (offer.status === 'active' && left === 0)) ? (
                <T muted>La reserva venció sin pago y el cupo pasó al siguiente.</T>
              ) : null}
              {item.status === 'offered' && offer?.status === 'cancelled' ? <T muted>Cancelaste la reserva.</T> : null}
              {item.status === 'skipped' ? <T muted>No se te asignó cupo: {SKIP[item.skipReason] ?? item.skipReason}.</T> : null}
            </Card>
          );
        }}
      />
    </Screen>
  );
}
