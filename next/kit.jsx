// The few pieces every screen shares.
import { Pressable, StyleSheet, Text, View } from 'react-native';
import tokens from './tokens';

const { radius, spacing } = tokens;
export const sans = 'system-ui, -apple-system, "Segoe UI", sans-serif';
export const title = '"Shantell Sans", ui-rounded, system-ui, sans-serif';

export function Button({ label, name, on, swatch, big, onPress, t }) {
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={name} accessibilityState={{ selected: !!on }} aria-pressed={!!on} onPress={onPress}
      style={[s.button, big && s.big, { backgroundColor: on ? t.accent : t.surface, borderColor: t.border }]}>
      {swatch ? <View style={[s.dot, { backgroundColor: swatch }]} /> : null}
      <Text style={[s.text, big && s.bigText, { color: on ? '#FFFFFF' : t.textPrimary }]}>{label}</Text>
    </Pressable>
  );
}

export const s = StyleSheet.create({
  text: { fontFamily: sans, fontSize: 13 },
  heading: { fontFamily: title, fontWeight: '600', fontSize: 16 },
  grow: { flex: 1 },
  stack: { gap: spacing.sm },
  row: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.xs },
  line: { flexDirection: 'row', alignItems: 'center', gap: spacing.xs },
  button: { flexDirection: 'row', alignItems: 'center', gap: spacing.xs, borderWidth: 1, borderRadius: radius.control, paddingVertical: spacing.xs, paddingHorizontal: spacing.sm, minHeight: 30, justifyContent: 'center' },
  big: { minHeight: 56, paddingHorizontal: spacing.md },
  bigText: { fontSize: 18, fontWeight: '600' },
  dot: { width: 12, height: 12, borderRadius: radius.pill, borderWidth: 1, borderColor: '#8A8A8A' },
});
