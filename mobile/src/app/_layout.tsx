import { Stack } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import { SessionProvider } from '../lib/session';
import { useTheme } from '../components/ui';

export default function RootLayout() {
  const t = useTheme();
  return (
    <SessionProvider>
      <StatusBar style={t.dark ? 'light' : 'dark'} />
      <Stack
        screenOptions={{
          headerStyle: { backgroundColor: t.card },
          headerTintColor: t.text,
          contentStyle: { backgroundColor: t.bg },
        }}
      >
        <Stack.Screen name="index" options={{ headerShown: false }} />
        <Stack.Screen name="login" options={{ title: 'Ingresar' }} />
        <Stack.Screen name="register" options={{ title: 'Crear cuenta' }} />
        <Stack.Screen name="home" options={{ title: 'Ticketing' }} />
        <Stack.Screen name="events/index" options={{ title: 'Cartelera' }} />
        <Stack.Screen name="events/[id]" options={{ title: 'Evento' }} />
        <Stack.Screen name="checkout/[id]" options={{ title: 'Pago', gestureEnabled: false }} />
        <Stack.Screen name="wallet/index" options={{ title: 'Mi billetera' }} />
        <Stack.Screen name="wallet/[id]" options={{ title: 'Entrada' }} />
        <Stack.Screen name="transfers" options={{ title: 'Transferencias' }} />
        <Stack.Screen name="history" options={{ title: 'Historial' }} />
        <Stack.Screen name="waitlist" options={{ title: 'Lista de espera' }} />
        <Stack.Screen name="scanner/index" options={{ title: 'Modo escáner' }} />
        <Stack.Screen name="scanner/scan" options={{ title: 'Escanear', headerBackVisible: false }} />
      </Stack>
    </SessionProvider>
  );
}
