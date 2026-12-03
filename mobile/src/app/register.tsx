import { router } from 'expo-router';
import { useState } from 'react';
import { ScrollView } from 'react-native';
import { Button, Card, ErrorView, Input, Screen, T } from '../components/ui';
import { useSession } from '../lib/session';

export default function Register() {
  const { register } = useSession();
  const [fullName, setFullName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

  async function submit() {
    setBusy(true);
    setError(null);
    try {
      await register(email.trim(), password, fullName.trim());
      router.replace('/home');
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Screen>
      <ScrollView keyboardShouldPersistTaps="handled">
        <Card style={{ gap: 14 }}>
          <Input label="Nombre completo" testID="register-name" value={fullName} onChangeText={setFullName} autoComplete="name" />
          <Input label="Correo" testID="register-email" value={email} onChangeText={setEmail} autoCapitalize="none" keyboardType="email-address" autoComplete="email" />
          <Input label="Contraseña (mínimo 10 caracteres)" testID="register-password" value={password} onChangeText={setPassword} secureTextEntry autoComplete="new-password" />
          <ErrorView error={error} />
          <Button title="Crear cuenta" testID="register-submit" onPress={submit} loading={busy} disabled={!email || password.length < 10 || fullName.length < 2} />
          <T muted size={12}>Las cuentas nuevas son de asistente. El staff y los organizadores los crea un administrador.</T>
        </Card>
      </ScrollView>
    </Screen>
  );
}
