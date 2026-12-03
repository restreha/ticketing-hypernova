import { router, useLocalSearchParams } from 'expo-router';
import { useEffect, useRef, useState } from 'react';
import { Alert, ScrollView, View } from 'react-native';
import { RotatingQr } from '../../components/RotatingQr';
import { Button, Card, ErrorView, Input, Loading, OfflineBanner, Pill, Screen, T, TICKET_STATUS, useTheme } from '../../components/ui';
import { api, money, newIdempotencyKey, when } from '../../lib/api';
import { getHolderKey } from '../../lib/holder-key';
import { useWallet } from '../../lib/use-wallet';

export default function TicketScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const t = useTheme();
  const { tickets, offline, syncedAt, refresh } = useWallet();
  const [secretKey, setSecretKey] = useState<Uint8Array | null>(null);
  const [toEmail, setToEmail] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);
  const refundKey = useRef(newIdempotencyKey());

  useEffect(() => {
    getHolderKey().then((k) => setSecretKey(k.secretKey));
  }, []);

  const ticket = tickets?.find((x) => x.id === id);
  if (!tickets || !secretKey) return <Screen><Loading /></Screen>;
  if (!ticket) return <Screen><T>La entrada ya no está en tu billetera (¿fue transferida?).</T></Screen>;

  async function run(label: string, fn: () => Promise<unknown>) {
    setBusy(label);
    setError(null);
    try {
      await fn();
      await refresh();
    } catch (e) {
      setError(e);
    } finally {
      setBusy(null);
    }
  }

  const refundable = ticket.status === 'valid' && ticket.purchasedByMe && new Date(ticket.event.refundDeadline) > new Date();
  return (
    <Screen>
      <ScrollView contentContainerStyle={{ gap: 12, paddingBottom: 40 }}>
        {offline ? <OfflineBanner since={syncedAt} /> : null}
        <Card style={{ gap: 4 }}>
          <T size={20} bold>{ticket.event.name}</T>
          <T muted>{when(ticket.event.startsAt)} · {ticket.event.venue}</T>
          <View style={{ flexDirection: 'row', justifyContent: 'space-between', marginTop: 6 }}>
            <T>Zona {ticket.zone.name} · {money(ticket.priceCents)}</T>
            <Pill label={TICKET_STATUS[ticket.status]} color={ticket.status === 'valid' ? t.ok : t.danger} />
          </View>
        </Card>

        {ticket.status === 'valid' && ticket.credential ? (
          <Card style={{ alignItems: 'center' }}>
            <RotatingQr credential={ticket.credential} secretKey={secretKey} />
          </Card>
        ) : ticket.status === 'valid' ? (
          <Card><T>Conéctate a internet una vez para activar el código de esta entrada en este teléfono.</T></Card>
        ) : (
          <Card><T muted>{ticket.status === 'used' ? `Usada ${ticket.usedAt ? when(ticket.usedAt) : ''}` : 'Esta entrada ya no es válida.'}</T></Card>
        )}

        <ErrorView error={error} />

        {ticket.status === 'valid' ? (
          ticket.pendingTransfer ? (
            <Card style={{ gap: 8 }}>
              <T bold>Transferencia pendiente</T>
              <T muted>Enviada a {ticket.pendingTransfer.toEmail}. Hasta que la acepten, la entrada sigue siendo tuya.</T>
              <Button title="Cancelar transferencia" kind="secondary" loading={busy === 'cancel'} onPress={() => run('cancel', () => api(`/transfers/${ticket.pendingTransfer!.id}/cancel`, { method: 'POST' }))} />
            </Card>
          ) : (
            <Card style={{ gap: 8 }}>
              <T bold>Transferir a otra persona</T>
              <Input label="Correo del destinatario" value={toEmail} onChangeText={setToEmail} autoCapitalize="none" keyboardType="email-address" />
              <T muted size={12}>Cuando la acepte, tu código dejará de funcionar en la puerta.</T>
              <Button title="Transferir" disabled={!toEmail || offline} loading={busy === 'transfer'} onPress={() => run('transfer', () => api(`/tickets/${ticket.id}/transfers`, { method: 'POST', body: { toEmail: toEmail.trim() } }))} />
            </Card>
          )
        ) : null}

        {refundable ? (
          <Button
            title="Solicitar reembolso"
            kind="danger"
            disabled={offline}
            loading={busy === 'refund'}
            onPress={() =>
              Alert.alert('Reembolso', `Se devolverán ${money(ticket.priceCents)} y la entrada quedará anulada.`, [
                { text: 'Volver', style: 'cancel' },
                {
                  text: 'Reembolsar',
                  style: 'destructive',
                  onPress: () => run('refund', async () => {
                    await api(`/tickets/${ticket.id}/refund`, { method: 'POST', idempotencyKey: refundKey.current });
                    router.back();
                  }),
                },
              ])
            }
          />
        ) : null}
      </ScrollView>
    </Screen>
  );
}
