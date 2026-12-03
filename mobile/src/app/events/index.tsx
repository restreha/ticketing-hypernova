import { router } from 'expo-router';
import { useCallback, useEffect, useState } from 'react';
import { FlatList, Pressable, RefreshControl, View } from 'react-native';
import { Card, Empty, ErrorView, Loading, Screen, T, useTheme } from '../../components/ui';
import { api, money, when } from '../../lib/api';

interface Zone { id: string; name: string; available: number; capacity: number; currentPhase: { kind: string; priceCents: number } | null }
interface Ev { id: string; name: string; venue: string; startsAt: string; salesState?: string; salesOpenAt?: string | null; zones: Zone[] }

export default function Events() {
  const t = useTheme();
  const [items, setItems] = useState<Ev[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<unknown>(null);

  const load = useCallback(async (reset: boolean) => {
    try {
      const r = await api<{ items: Ev[]; nextCursor: string | null }>(`/events?limit=20${!reset && cursor ? `&cursor=${cursor}` : ''}`);
      setItems((prev) => (reset ? r.items : [...prev, ...r.items]));
      setCursor(r.nextCursor);
      setError(null);
    } catch (e) {
      setError(e);
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, [cursor]);

  useEffect(() => {
    void load(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (loading) return <Screen><Loading /></Screen>;
  return (
    <Screen>
      {error ? <ErrorView error={error} onRetry={() => void load(true)} /> : null}
      <FlatList
        data={items}
        keyExtractor={(e) => e.id}
        contentContainerStyle={{ gap: 12, paddingBottom: 24 }}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => { setRefreshing(true); void load(true); }} />}
        onEndReached={() => cursor && void load(false)}
        ListEmptyComponent={error ? undefined : <Empty title="No hay eventos a la venta" hint="Desliza hacia abajo para actualizar." />}
        renderItem={({ item }) => {
          const available = item.zones.reduce((a, z) => a + z.available, 0);
          const prices = item.zones.map((z) => z.currentPhase?.priceCents).filter((p): p is number => p !== undefined);
          return (
            <Pressable onPress={() => router.push(`/events/${item.id}`)}>
              <Card style={{ gap: 4 }}>
                <T bold size={17}>{item.name}</T>
                <T muted>{when(item.startsAt)} · {item.venue}</T>
                <View style={{ flexDirection: 'row', justifyContent: 'space-between', marginTop: 6 }}>
                  <T color={available ? t.ok : t.danger}>{available ? `${available} disponibles` : 'Agotado'}</T>
                  <T bold>{prices.length ? `desde ${money(Math.min(...prices))}` : item.salesOpenAt ? `venta abre ${when(item.salesOpenAt)}` : 'sin venta activa'}</T>
                </View>
              </Card>
            </Pressable>
          );
        }}
      />
    </Screen>
  );
}
