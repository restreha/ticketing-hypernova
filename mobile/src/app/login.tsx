import { Link, router } from 'expo-router';
import { useState } from 'react';
import { KeyboardAvoidingView, Platform, View } from 'react-native';
import { Button, Card, ErrorView, Input, Screen, T } from '../components/ui';
import { API_URL } from '../lib/api';
import { useSession } from '../lib/session';

export default function Login() {
  const { login } = useSession();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

  async function submit() {
    setBusy(true);
    setError(null);
    try {
      await login(email.trim(), password);
      router.replace('/home');
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  }

  return (
    <KeyboardAvoidingView style={{ flex: 1 }} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
      <Screen style={{ justifyContent: 'center' }}>
        <Card style={{ gap: 14 }}>
          <T size={22} bold>Ticketing Hypernova</T>
          <T muted>Entradas para asistentes y escáner para el staff.</T>
          <Input label="Correo" testID="login-email" value={email} onChangeText={setEmail} autoCapitalize="none" keyboardType="email-address" autoComplete="email" />
          <Input label="Contraseña" testID="login-password" value={password} onChangeText={setPassword} secureTextEntry autoComplete="password" />
          <ErrorView error={error} />
          <Button title="Ingresar" testID="login-submit" onPress={submit} loading={busy} disabled={!email || !password} />
          <View style={{ alignItems: 'center' }}>
            <Link href="/register">
              <T muted>¿No tienes cuenta? Regístrate</T>
            </Link>
          </View>
        </Card>
        <T muted size={11} center>API: {API_URL}</T>
      </Screen>
    </KeyboardAvoidingView>
  );
}
