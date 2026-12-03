import { memo, useEffect, useMemo, useState } from 'react';
import { View } from 'react-native';
import QRCode from 'react-native-qrcode-svg';
import { serverNowSec } from '../lib/api';
import { buildRotatingCode, ROTATION_SECONDS, SignedCertificate, windowStart } from '../shared/ticket-token';
import { T, useTheme } from './ui';

/**
 * Código rotativo. El QR se recalcula SOLO cuando cambia la ventana de 10 s (useMemo
 * con la ventana como dependencia), no en cada render ni en cada tick del contador.
 * Usa la hora del servidor (offset medido en cada respuesta) para tolerar relojes
 * desajustados; sin red sigue funcionando con el último offset conocido.
 */
export const RotatingQr = memo(function RotatingQr({ credential, secretKey }: { credential: SignedCertificate; secretKey: Uint8Array }) {
  const t = useTheme();
  const [now, setNow] = useState(serverNowSec());
  useEffect(() => {
    const timer = setInterval(() => setNow(serverNowSec()), 1000);
    return () => clearInterval(timer);
  }, []);
  const window = windowStart(now);
  const code = useMemo(() => buildRotatingCode(credential, secretKey, window), [credential, secretKey, window]);
  const left = ROTATION_SECONDS - (now - window);
  return (
    <View style={{ alignItems: 'center', gap: 10 }}>
      <View style={{ padding: 14, backgroundColor: '#fff', borderRadius: 12 }}>
        <QRCode value={code} size={250} ecl="M" />
      </View>
      <View style={{ height: 4, width: 250, backgroundColor: t.border, borderRadius: 2 }}>
        <View style={{ height: 4, width: (250 * left) / ROTATION_SECONDS, backgroundColor: t.accent, borderRadius: 2 }} />
      </View>
      <T muted size={12}>El código cambia cada {ROTATION_SECONDS} s · una captura de pantalla no sirve</T>
    </View>
  );
});
