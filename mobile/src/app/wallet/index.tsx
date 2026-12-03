import { router } from 'expo-router';
import { FlatList, Pressable, RefreshControl, View } from 'react-native';
import { Card, Empty, ErrorView, Loading, OfflineBanner, Pill, Screen, T, TICKET_STATUS, useTheme } from '../../components/ui';
import { when } from '../../lib/api';
import { useWallet } from '../../lib/use-wallet';

export default function Wallet() {
  const t = useTheme();
  const { tickets, offline, error, refreshing, refresh, syncedAt } = useWallet();
  const color = (s: string) => (s === 'valid' ? t.ok : s === 'used' ? t.accent : t.danger);

  if (!tickets) return <Screen><Loading label="Abriendo billetera…" /></Screen>;
  return (
    <Screen>
      {offline ? <OfflineBanner since={syncedAt} /> : null}
      {error ? <ErrorView error={error} onRetry={refresh} /> : null}
      <FlatList
        data={tickets}
        keyExtractor={(x) => x.id}
        initialNumToRender={8}
        windowSize={7}
        contentContainerStyle={{ gap: 10, paddingBottom: 24 }}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={refresh} />}
        ListEmptyComponent={<Empty title="Aún no tienes entradas" hint="Compra desde la cartelera." />}
        renderItem={({ item }) => (
          <Pressable onPress={() => router.push(`/wallet/${item.id}`)}>
            <Card style={{ gap: 4 }}>
              <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' }}>
                <T bold size={16}>{item.event.name}</T>
                <Pill label={TICKET_STATUS[item.status]} color={color(item.status)} />
              </View>
              <T muted>{when(item.event.startsAt)} · {item.zone.name}</T>
              {item.pendingTransfer ? <T color={t.warn} size={13}>Transferencia pendiente a {item.pendingTransfer.toEmail}</T> : null}
              {item.status === 'valid' && !item.credential ? <T color={t.warn} size={13}>Conéctate una vez para activar el código</T> : null}
            </Card>
          </Pressable>
        )}
      />
    </Screen>
  );
}
