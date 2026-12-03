import { useCallback, useEffect, useState } from 'react';
import { FlatList, RefreshControl, View } from 'react-native';
import { Card, Empty, ErrorView, Loading, Pill, Screen, T, TICKET_STATUS, useTheme } from '../components/ui';
import { api, money, when } from '../lib/api';
import { useWallet } from '../lib/use-wallet';

const RES_STATUS: Record<string, string> = { active: 'Reservada', paid: 'Pagada', expired: 'Vencida', cancelled: 'Cancelada' };
const PAY: Record<string, string> = { succeeded: 'Pagada', refunded: 'Reembolsada', partially_refunded: 'Reembolso parcial' };

/** Historial de compras y estado de cada entrada: pagada, reembolsada, transferida, usada. */
export default function History() {
  const t = useTheme();
  const wallet = useWallet();
  const [items, setItems] = useState<any[] | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [refreshing, setRefreshing] = useState(false);

  const load = useCallback(async () => {
    try {
      setItems((await api('/me/purchases')).items);
      setError(null);
    } catch (e) {
      setError(e);
      setItems((cur) => cur ?? []);
    } finally {
      setRefreshing(false);
    }
  }, []);
  useEffect(() => void load(), [load]);

  if (!items) return <Screen><Loading /></Screen>;
  const statusColor = (s: string) => (s === 'valid' || s === 'paid' || s === 'succeeded' ? t.ok : s === 'used' || s === 'transferred' ? t.accent : s === 'active' ? t.warn : t.danger);
  const ticketRows = [
    ...(wallet.tickets ?? []).map((x) => ({ key: x.id, name: x.event.name, zone: x.zone.name, status: x.status })),
    ...wallet.transferred.map((x) => ({ key: x.transferId, name: x.event.name, zone: x.zone.name, status: 'transferred' })),
  ];
  return (
    <Screen>
      {error ? <ErrorView error={error} onRetry={load} /> : null}
      <FlatList
        data={items}
        keyExtractor={(x) => x.id}
        contentContainerStyle={{ gap: 10, paddingBottom: 24 }}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => { setRefreshing(true); void load(); void wallet.refresh(); }} />}
        ListHeaderComponent={
          <View style={{ gap: 6, marginBottom: 6 }}>
            <T bold>Mis entradas</T>
            {ticketRows.length === 0 ? <T muted size={13}>Sin entradas.</T> : ticketRows.map((r) => (
              <View key={r.key} style={{ flexDirection: 'row', justifyContent: 'space-between' }}>
                <T size={14}>{r.name} · {r.zone}</T>
                <Pill label={TICKET_STATUS[r.status]} color={statusColor(r.status)} />
              </View>
            ))}
            <T bold>Compras</T>
          </View>
        }
        ListEmptyComponent={<Empty title="Sin compras todavía" />}
        renderItem={({ item }) => (
          <Card style={{ gap: 4 }}>
            <View style={{ flexDirection: 'row', justifyContent: 'space-between' }}>
              <T bold>{item.eventName}</T>
              <Pill label={item.payment ? PAY[item.payment.status] ?? item.payment.status : RES_STATUS[item.status]} color={statusColor(item.payment?.status ?? item.status)} />
            </View>
            <T muted>{item.quantity} × {item.zoneName} · {money(item.totalCents)} · {when(item.createdAt)}</T>
            {item.payment?.refundedCents ? <T color={t.danger} size={13}>Reembolsado {money(item.payment.refundedCents)}</T> : null}
            {item.payment?.outcome === 'refunded_late' ? <T muted size={12}>Pago tardío sin cupo: reembolso automático.</T> : null}
          </Card>
        )}
      />
    </Screen>
  );
}
