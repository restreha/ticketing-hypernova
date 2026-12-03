import { router } from 'expo-router';
import { useEffect, useState } from 'react';
import { ScrollView } from 'react-native';
import { Button, Card, ErrorView, Input, Loading, Screen, T, useTheme } from '../../components/ui';
import { api } from '../../lib/api';
import { setCurrentSession } from '../../lib/scanner-current';
import { ScannerSession } from '../../lib/scanner-store';
import { useSession } from '../../lib/session';

/** Inicio de turno: evento + puerta. Necesita red una vez; luego el turno sobrevive sin red. */
export default function ScannerSetup() {
  const t = useTheme();
  const { user } = useSession();
  const [restored, setRestored] = useState<ScannerSession | null | undefined>(undefined);
  const [events, setEvents] = useState<any[] | null>(null);
  const [eventId, setEventId] = useState<string | null>(null);
  const [gates, setGates] = useState<any[]>([]);
  const [gateId, setGateId] = useState<string | null>(null);
  const [deviceName, setDeviceName] = useState(`Teléfono de ${user?.fullName.split(' ')[0] ?? 'staff'}`);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    ScannerSession.restore().then(setRestored, () => setRestored(null));
    api('/scanner/events').then((r) => setEvents(r.items), (e) => { setError(e); setEvents([]); });
  }, []);

  useEffect(() => {
    if (!eventId) return;
    setGateId(null);
    api(`/scanner/events/${eventId}/manifest`).then((m) => setGates(m.gates), setError);
  }, [eventId]);

  async function start() {
    if (!eventId || !gateId) return;
    setBusy(true);
    setError(null);
    try {
      setCurrentSession(await ScannerSession.start(eventId, gateId, deviceName));
      router.replace('/scanner/scan');
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  }

  if (restored === undefined || events === null) return <Screen><Loading /></Screen>;
  return (
    <Screen>
      <ScrollView contentContainerStyle={{ gap: 12, paddingBottom: 32 }}>
        {restored ? (
          <Card style={{ gap: 8, borderColor: t.accent, borderWidth: 2 }}>
            <T bold>Turno abierto</T>
            <T muted>{restored.shift.eventName} · {restored.shift.gateName}</T>
            <T muted size={13}>{restored.pending} escaneos pendientes de sincronizar</T>
            <Button title="Continuar escaneando" onPress={() => { setCurrentSession(restored); router.replace('/scanner/scan'); }} />
          </Card>
        ) : null}
        <T bold>{restored ? 'O abrir un turno nuevo' : 'Abrir turno'}</T>
        <ErrorView error={error} />
        {events.length === 0 ? <T muted>No tienes eventos asignados.</T> : null}
        {events.map((e) => (
          <Button key={e.id} title={`${eventId === e.id ? '● ' : '○ '}${e.name}`} kind="secondary" onPress={() => setEventId(e.id)} />
        ))}
        {eventId ? (
          <>
            <T bold>Puerta</T>
            {gates.map((g) => (
              <Button key={g.id} title={`${gateId === g.id ? '● ' : '○ '}${g.name}`} kind="secondary" onPress={() => setGateId(g.id)} />
            ))}
          </>
        ) : null}
        <Input label="Nombre de este dispositivo" value={deviceName} onChangeText={setDeviceName} />
        <Button title="Iniciar turno" onPress={start} loading={busy} disabled={!eventId || !gateId} />
        <T muted size={12}>Al iniciar se descargan las claves públicas del emisor y la lista de revocaciones. Después puedes poner el teléfono en modo avión.</T>
      </ScrollView>
    </Screen>
  );
}
