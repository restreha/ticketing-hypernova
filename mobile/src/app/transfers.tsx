import { useCallback, useEffect, useState } from 'react';
import { RefreshControl, SectionList, View } from 'react-native';
import { Button, Card, Empty, ErrorView, Loading, Pill, Screen, T, useTheme } from '../components/ui';
import { api, when } from '../lib/api';

const STATUS: Record<string, string> = { pending: 'Pendiente', accepted: 'Aceptada', cancelled: 'Cancelada' };

export default function Transfers() {
  const t = useTheme();
  const [incoming, setIncoming] = useState<any[] | null>(null);
  const [outgoing, setOutgoing] = useState<any[]>([]);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);

  const load = useCallback(async () => {
    try {
      const [i, o] = await Promise.all([api('/me/transfers/incoming'), api('/me/transfers/outgoing')]);
      setIncoming(i.items);
      setOutgoing(o.items);
      setError(null);
    } catch (e) {
      setError(e);
      setIncoming((cur) => cur ?? []);
    } finally {
      setRefreshing(false);
    }
  }, []);
  useEffect(() => void load(), [load]);

  if (!incoming) return <Screen><Loading /></Screen>;
  const color = (s: string) => (s === 'accepted' ? t.ok : s === 'pending' ? t.warn : t.muted);
  return (
    <Screen>
      {error ? <ErrorView error={error} onRetry={load} /> : null}
      <SectionList
        sections={[
          { title: 'Recibidas (por aceptar)', data: incoming, kind: 'in' },
          { title: 'Enviadas', data: outgoing, kind: 'out' },
        ]}
        keyExtractor={(x) => x.id}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => { setRefreshing(true); void load(); }} />}
        renderSectionHeader={({ section }) => <View style={{ paddingVertical: 8 }}><T bold>{section.title}</T>{section.data.length === 0 ? <T muted size={13}>Nada por aquí.</T> : null}</View>}
        ItemSeparatorComponent={() => <View style={{ height: 8 }} />}
        renderItem={({ item, section }) => (
          <Card style={{ gap: 4 }}>
            {section.kind === 'in' ? (
              <>
                <T bold>{item.event.name} · {item.zone.name}</T>
                <T muted>De {item.from.name} ({item.from.email})</T>
                <Button title="Aceptar entrada" loading={busy === item.id} onPress={async () => {
                  setBusy(item.id);
                  try {
                    await api(`/transfers/${item.id}/accept`, { method: 'POST' });
                    await load();
                  } catch (e) {
                    setError(e);
                  } finally {
                    setBusy(null);
                  }
                }} />
              </>
            ) : (
              <>
                <View style={{ flexDirection: 'row', justifyContent: 'space-between' }}>
                  <T bold>{item.eventName}</T>
                  <Pill label={STATUS[item.status]} color={color(item.status)} />
                </View>
                <T muted>Para {item.toEmail} · {when(item.createdAt)}</T>
              </>
            )}
          </Card>
        )}
        ListEmptyComponent={<Empty title="Sin transferencias" />}
      />
    </Screen>
  );
}
