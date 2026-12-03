import { router } from 'expo-router';
import { Pressable, ScrollView, View } from 'react-native';
import { Button, Card, Screen, T, useTheme } from '../components/ui';
import { clearWallet } from '../lib/wallet';
import { useSession } from '../lib/session';

function Tile({ title, hint, href }: { title: string; hint: string; href: string }) {
  const t = useTheme();
  return (
    <Pressable onPress={() => router.push(href as any)} style={({ pressed }) => ({ opacity: pressed ? 0.7 : 1 })}>
      <Card>
        <T bold size={17}>{title}</T>
        <T muted>{hint}</T>
        <View style={{ height: 2, width: 32, backgroundColor: t.accent, marginTop: 8, borderRadius: 2 }} />
      </Card>
    </Pressable>
  );
}

export default function Home() {
  const { user, logout } = useSession();
  if (!user) return null;
  const canScan = user.role !== 'attendee';
  return (
    <Screen>
      <ScrollView contentContainerStyle={{ gap: 12 }}>
        <T size={20} bold>Hola, {user.fullName.split(' ')[0]}</T>
        <T muted>{user.email} · {user.role}</T>
        <Tile title="Cartelera" hint="Eventos, zonas, precios y disponibilidad" href="/events" />
        <Tile title="Mi billetera" hint="Tus entradas con código rotativo, también sin red" href="/wallet" />
        <Tile title="Transferencias" hint="Enviar, aceptar y ver el estado" href="/transfers" />
        <Tile title="Lista de espera" hint="Zonas agotadas en las que esperas cupo" href="/waitlist" />
        <Tile title="Historial" hint="Compras, reembolsos y estados" href="/history" />
        {canScan ? <Tile title="Modo escáner" hint="Turno en una puerta. Funciona en modo avión" href="/scanner" /> : null}
        <Button
          title="Cerrar sesión"
          kind="secondary"
          onPress={async () => {
            await clearWallet();
            await logout();
            router.replace('/login');
          }}
        />
      </ScrollView>
    </Screen>
  );
}
