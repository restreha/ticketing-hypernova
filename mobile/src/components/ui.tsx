import { ReactNode } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Text, TextInput, TextInputProps, useColorScheme, View, ViewStyle } from 'react-native';
import { ApiError } from '../lib/api';

export function useTheme() {
  const dark = useColorScheme() === 'dark';
  return {
    dark,
    bg: dark ? '#12151b' : '#f6f7f9',
    card: dark ? '#1b2029' : '#ffffff',
    text: dark ? '#e8ebf1' : '#1c2330',
    muted: dark ? '#98a2b3' : '#667085',
    border: dark ? '#2c3340' : '#e3e6ec',
    accent: dark ? '#8b82ff' : '#4b3fe0',
    onAccent: dark ? '#12151b' : '#ffffff',
    ok: dark ? '#4cc38a' : '#1f8a5b',
    warn: dark ? '#e0a84a' : '#b7791f',
    danger: dark ? '#ff6b81' : '#c4314b',
  };
}

export function Screen({ children, style }: { children: ReactNode; style?: ViewStyle }) {
  const t = useTheme();
  return <View style={[{ flex: 1, backgroundColor: t.bg, padding: 16 }, style]}>{children}</View>;
}

export function Card({ children, style }: { children: ReactNode; style?: ViewStyle }) {
  const t = useTheme();
  return <View style={[{ backgroundColor: t.card, borderColor: t.border, borderWidth: 1, borderRadius: 12, padding: 14 }, style]}>{children}</View>;
}

export function T({ children, muted, size = 15, bold, color, center }: { children: ReactNode; muted?: boolean; size?: number; bold?: boolean; color?: string; center?: boolean }) {
  const t = useTheme();
  return <Text style={{ color: color ?? (muted ? t.muted : t.text), fontSize: size, fontWeight: bold ? '700' : '400', textAlign: center ? 'center' : 'left' }}>{children}</Text>;
}

export function Button({ title, onPress, kind = 'primary', disabled, loading, testID }: { title: string; onPress: () => void; kind?: 'primary' | 'secondary' | 'danger'; disabled?: boolean; loading?: boolean; testID?: string }) {
  const t = useTheme();
  const bg = kind === 'primary' ? t.accent : kind === 'danger' ? t.danger : 'transparent';
  const fg = kind === 'secondary' ? t.text : t.onAccent;
  return (
    <Pressable
      accessibilityRole="button"
      testID={testID}
      onPress={onPress}
      disabled={disabled || loading}
      style={({ pressed }) => [styles.button, { backgroundColor: bg, borderColor: kind === 'secondary' ? t.border : bg, opacity: disabled ? 0.5 : pressed ? 0.8 : 1 }]}
    >
      {loading ? <ActivityIndicator color={fg} /> : <Text style={{ color: fg, fontWeight: '600', fontSize: 16 }}>{title}</Text>}
    </Pressable>
  );
}

export function Input(props: TextInputProps & { label: string }) {
  const t = useTheme();
  return (
    <View style={{ gap: 4 }}>
      <T muted size={13}>{props.label}</T>
      <TextInput
        placeholderTextColor={t.muted}
        {...props}
        style={{ borderWidth: 1, borderColor: t.border, borderRadius: 8, padding: 12, color: t.text, backgroundColor: t.card, fontSize: 16 }}
      />
    </View>
  );
}

export function Loading({ label = 'Cargando…' }: { label?: string }) {
  const t = useTheme();
  return (
    <View style={styles.center}>
      <ActivityIndicator color={t.accent} />
      <T muted>{label}</T>
    </View>
  );
}

export function Empty({ title, hint }: { title: string; hint?: string }) {
  return (
    <View style={styles.center}>
      <T bold>{title}</T>
      {hint ? <T muted center>{hint}</T> : null}
    </View>
  );
}

export function ErrorView({ error, onRetry }: { error: unknown; onRetry?: () => void }) {
  const t = useTheme();
  if (!error) return null;
  const e = error instanceof ApiError ? error : new ApiError(-1, 'ERROR', String(error));
  return (
    <View style={{ backgroundColor: t.dark ? '#3a1820' : '#fde8ec', borderRadius: 8, padding: 12, gap: 6 }}>
      <T color={t.danger} bold>{e.offline ? 'Sin conexión' : e.code}</T>
      <T color={t.danger}>{e.message}</T>
      {onRetry ? <Button title="Reintentar" kind="secondary" onPress={onRetry} /> : null}
    </View>
  );
}

export function Pill({ label, color }: { label: string; color: string }) {
  return (
    <View style={{ alignSelf: 'flex-start', borderRadius: 999, paddingHorizontal: 10, paddingVertical: 3, backgroundColor: `${color}22` }}>
      <Text style={{ color, fontSize: 12, fontWeight: '600' }}>{label}</Text>
    </View>
  );
}

export function OfflineBanner({ since }: { since?: string | null }) {
  const t = useTheme();
  return (
    <View style={{ backgroundColor: `${t.warn}22`, borderRadius: 8, padding: 10, marginBottom: 10 }}>
      <T color={t.warn} size={13}>
        Sin conexión: mostrando datos guardados{since ? ` (sincronizado ${new Date(since).toLocaleTimeString('es-PA')})` : ''}.
      </T>
    </View>
  );
}

const styles = StyleSheet.create({
  button: { borderRadius: 10, paddingVertical: 13, paddingHorizontal: 16, alignItems: 'center', borderWidth: 1 },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center', gap: 8, padding: 24 },
});

export const TICKET_STATUS: Record<string, string> = { valid: 'Pagada · válida', used: 'Usada', refunded: 'Reembolsada', voided: 'Anulada', transferred: 'Transferida' };
export const PHASE: Record<string, string> = { presale: 'Preventa', general: 'General', box_office: 'Taquilla' };
