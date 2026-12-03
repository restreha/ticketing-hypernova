import NetInfo from '@react-native-community/netinfo';
import { CameraView, useCameraPermissions } from 'expo-camera';
import { router } from 'expo-router';
import { useCallback, useEffect, useRef, useState } from 'react';
import { FlatList, Pressable, View } from 'react-native';
import { Button, Card, Input, Screen, T, useTheme } from '../../components/ui';
import { ApiError, serverNowSec } from '../../lib/api';
import { getCurrentSession, setCurrentSession } from '../../lib/scanner-current';
import { LocalScan, ScannerSession } from '../../lib/scanner-store';
import { ScanResult } from '../../shared/scanner-engine';

const LABEL: Record<ScanResult, string> = {
  valid: 'VÁLIDA · puede pasar',
  already_used: 'YA USADA',
  revoked: 'REVOCADA',
  expired_code: 'CÓDIGO EXPIRADO',
  wrong_event: 'EVENTO EQUIVOCADO',
  wrong_zone: 'ZONA EQUIVOCADA',
  invalid_signature: 'FIRMA INVÁLIDA',
  malformed: 'CÓDIGO ILEGIBLE',
};
const AUTO_SYNC_MS = 15_000;

export default function Scan() {
  const t = useTheme();
  const [session, setSession] = useState<ScannerSession | null>(getCurrentSession());
  const [permission, requestPermission] = useCameraPermissions();
  const [last, setLast] = useState<{ result: ScanResult; at: number } | null>(null);
  const [pending, setPending] = useState(session?.pending ?? 0);
  const [recent, setRecent] = useState<LocalScan[]>(session?.recent ?? []);
  const [online, setOnline] = useState<boolean | null>(null);
  const [syncState, setSyncState] = useState<{ busy: boolean; error?: string; at?: string | null }>({ busy: false, at: session?.lastSyncAt });
  const [manual, setManual] = useState('');
  const lastCode = useRef<{ data: string; at: number } | null>(null);

  useEffect(() => {
    if (!session) ScannerSession.restore().then((s) => (s ? (setCurrentSession(s), setSession(s), setPending(s.pending), setRecent(s.recent)) : router.replace('/scanner')));
  }, [session]);

  const refreshUi = useCallback((s: ScannerSession) => {
    setPending(s.pending);
    setRecent([...s.recent]);
    setSyncState((x) => ({ ...x, at: s.lastSyncAt }));
  }, []);

  const sync = useCallback(async (manualTrigger: boolean) => {
    const s = getCurrentSession();
    if (!s) return;
    setSyncState((x) => ({ ...x, busy: true, error: undefined }));
    try {
      await s.sync();
      setSyncState({ busy: false, at: s.lastSyncAt });
    } catch (e) {
      const msg = e instanceof ApiError && e.offline ? 'Sin red: se reintentará automáticamente' : (e as Error).message;
      setSyncState((x) => ({ ...x, busy: false, error: manualTrigger || !(e instanceof ApiError && e.offline) ? msg : undefined }));
    } finally {
      refreshUi(s);
    }
  }, [refreshUi]);

  // Sincronización automática: al recuperar la red y cada 15 s si hay conexión.
  useEffect(() => {
    const unsub = NetInfo.addEventListener((st) => {
      const isOn = !!st.isConnected && st.isInternetReachable !== false;
      setOnline(isOn);
      if (isOn) void sync(false);
    });
    const timer = setInterval(() => void sync(false), AUTO_SYNC_MS);
    return () => {
      unsub();
      clearInterval(timer);
    };
  }, [sync]);

  const handle = useCallback(async (data: string) => {
    const s = getCurrentSession();
    if (!s) return;
    const now = Date.now();
    // La cámara reporta el mismo QR muchas veces por segundo: se ignora 3 s.
    if (lastCode.current && lastCode.current.data === data && now - lastCode.current.at < 3000) return;
    lastCode.current = { data, at: now };
    const d = await s.scan(data, serverNowSec());
    setLast({ result: d.result, at: now });
    refreshUi(s);
  }, [refreshUi]);

  if (!session) return <Screen><T>Cargando turno…</T></Screen>;
  const color = (r: ScanResult) => (r === 'valid' ? t.ok : r === 'expired_code' || r === 'wrong_zone' ? t.warn : t.danger);
  const showResult = last && Date.now() - last.at < 2500;

  return (
    <Screen style={{ padding: 10, gap: 8 }}>
      <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' }}>
        <View style={{ flex: 1 }}>
          <T bold>{session.shift.gateName}</T>
          <T muted size={12}>{session.shift.eventName}</T>
        </View>
        <View style={{ alignItems: 'flex-end' }}>
          <T size={12} color={online ? t.ok : t.warn}>{online ? '● en línea' : '● sin red'}</T>
          <T size={12} muted>{pending} pendientes</T>
        </View>
      </View>

      <View style={{ height: 300, borderRadius: 12, overflow: 'hidden', backgroundColor: '#000' }}>
        {permission?.granted ? (
          <CameraView
            style={{ flex: 1 }}
            facing="back"
            barcodeScannerSettings={{ barcodeTypes: ['qr'] }}
            onBarcodeScanned={(r) => void handle(r.data)}
          />
        ) : (
          <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', gap: 10, padding: 16 }}>
            <T color="#fff" center>Se necesita la cámara para escanear.</T>
            <Button title="Permitir cámara" onPress={() => void requestPermission()} />
          </View>
        )}
        {showResult ? (
          <View style={{ position: 'absolute', left: 0, right: 0, bottom: 0, padding: 18, backgroundColor: color(last.result) }}>
            <T color="#fff" bold size={22} center>{LABEL[last.result]}</T>
          </View>
        ) : null}
      </View>

      <View style={{ flexDirection: 'row', gap: 8 }}>
        <View style={{ flex: 1 }}><Button title={syncState.busy ? 'Sincronizando…' : 'Sincronizar'} kind="secondary" onPress={() => void sync(true)} disabled={syncState.busy} /></View>
        <View style={{ flex: 1 }}>
          <Button title="Terminar turno" kind="secondary" onPress={async () => {
            try {
              await session.end();
              setCurrentSession(null);
              router.replace('/home');
            } catch {
              setSyncState((x) => ({ ...x, error: 'Para cerrar el turno se necesita red y subir los pendientes.' }));
            }
          }} />
        </View>
      </View>
      <T muted size={11}>Última sincronización: {syncState.at ? new Date(syncState.at).toLocaleTimeString('es-PA') : 'nunca'}{syncState.error ? ` · ${syncState.error}` : ''}</T>

      <Card style={{ padding: 8, gap: 6 }}>
        <Input label="Ingresar código manualmente (sin cámara)" value={manual} onChangeText={setManual} autoCapitalize="none" autoCorrect={false} />
        <Button title="Verificar" kind="secondary" disabled={!manual} onPress={() => { lastCode.current = null; void handle(manual.trim()); setManual(''); }} />
      </Card>

      <FlatList
        data={recent}
        keyExtractor={(x) => x.id}
        initialNumToRender={10}
        windowSize={5}
        removeClippedSubviews
        renderItem={({ item }) => (
          <Pressable style={{ flexDirection: 'row', justifyContent: 'space-between', paddingVertical: 5, borderBottomWidth: 1, borderColor: t.border }}>
            <T size={13} color={color(item.result)}>{LABEL[item.result]}</T>
            <T size={12} muted>
              {new Date(item.scannedAt).toLocaleTimeString('es-PA')} {item.synced ? (item.serverOutcome === 'duplicate_entry' ? '· DOBLE INGRESO' : '· ✓') : '· pendiente'}
            </T>
          </Pressable>
        )}
      />
    </Screen>
  );
}
