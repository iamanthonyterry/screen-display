import { useEffect, useState } from 'react';
import { AppRegistry, Image, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import tokens from './tokens';

const { radius, spacing } = tokens;
// Video is judged against neutral gray in both themes, so this does not follow the theme.
const SURROUND = '#171717';
const sans = 'system-ui, -apple-system, "Segoe UI", sans-serif';
const title = '"Shantell Sans", ui-rounded, system-ui, sans-serif';

function Button({ label, on, onPress, t }) {
  return (
    <Pressable accessibilityRole="button" accessibilityState={{ selected: !!on }} onPress={onPress}
      style={[s.button, { backgroundColor: on ? t.accent : t.surface, borderColor: t.border }]}>
      <Text style={[s.text, { color: on ? '#FFFFFF' : t.textPrimary }]}>{label}</Text>
    </Pressable>
  );
}

// An area whose controls arrive in a later phase: says so instead of showing dead buttons.
function Area({ name, note, t, style }) {
  return (
    <View style={[s.area, { backgroundColor: t.backgroundSecondary, borderColor: t.border }, style]}>
      <Text accessibilityRole="header" style={[s.heading, { color: t.textPrimary }]}>{name}</Text>
      <Text style={[s.text, { color: t.textSecondary }]}>{note}</Text>
    </View>
  );
}

function Monitor({ name, t }) {
  return (
    <View style={s.monitor}>
      <Text style={[s.text, { color: t.textSecondary }]}>{name}</Text>
      <View style={s.screen}><Text style={[s.text, { color: '#C4C4C4' }]}>No video yet</Text></View>
    </View>
  );
}

function Field({ label, value, onSave, t }) {
  const [text, setText] = useState(value);
  useEffect(() => setText(value), [value]);
  return (
    <View style={s.field}>
      <Text style={[s.text, { color: t.textSecondary }]}>{label}</Text>
      <TextInput accessibilityLabel={label} value={text} onChangeText={setText} onBlur={() => onSave(text)}
        onSubmitEditing={() => onSave(text)} style={[s.input, { color: t.textPrimary, backgroundColor: t.surface, borderColor: t.border }]} />
    </View>
  );
}

function Settings({ data, run, t }) {
  const { profile } = data;
  const save = changes => run(() => window.show.saveProfile({ ...profile, ...changes }));
  return (
    <ScrollView contentContainerStyle={s.settings}>
      <Text accessibilityRole="header" style={[s.heading, { color: t.textPrimary }]}>Organization</Text>
      <Field label="Organization name" value={profile.name} onSave={name => save({ name })} t={t} />
      <Field label="Output source name" value={profile.outputName} onSave={outputName => save({ outputName })} t={t} />
      <Text style={[s.text, { color: t.textSecondary }]}>Receivers will see “{profile.outputName} Program” once outputs are added.</Text>
      <Text style={[s.text, { color: t.textSecondary }]}>Accent color</Text>
      <View style={s.row}>
        {Object.entries(tokens.accents).map(([key, hex]) => (
          <Pressable key={key} accessibilityRole="button" accessibilityLabel={`${key} accent`} accessibilityState={{ selected: profile.accent === key }}
            onPress={() => save({ accent: key })} style={[s.swatch, { backgroundColor: hex, borderColor: profile.accent === key ? t.textPrimary : 'transparent' }]} />
        ))}
      </View>
      <View style={s.row}>
        <Button label="Dark" on={profile.theme === 'dark'} onPress={() => save({ theme: 'dark' })} t={t} />
        <Button label="Light" on={profile.theme === 'light'} onPress={() => save({ theme: 'light' })} t={t} />
      </View>
      <View style={s.row}>
        <Button label="Choose logo" onPress={() => run(window.show.chooseLogo)} t={t} />
        {profile.logo ? <Button label="Remove logo" onPress={() => save({ logo: '' })} t={t} /> : null}
      </View>
      <View style={s.row}>
        <Button label="Export profile" onPress={() => run(window.show.exportProfile)} t={t} />
        <Button label="Import profile" onPress={() => run(window.show.importProfile)} t={t} />
      </View>
      <Text style={[s.text, { color: t.textSecondary }]}>
        {data.imported ? `${data.imported} Canvas settings carried over from the earlier version.` : 'No earlier Canvas settings were found.'}
      </Text>
    </ScrollView>
  );
}

function App() {
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [settings, setSettings] = useState(false);
  const run = action => action().then(next => { setData(next); setError(''); })
    .catch(e => setError(e.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '')));
  useEffect(() => { run(window.show.state); }, []);
  if (!data) return <Text style={s.text}>{error || 'Starting…'}</Text>;

  const { profile } = data;
  const t = { ...tokens[profile.theme], accent: tokens.accents[profile.accent] };
  return (
    <View style={[s.root, { backgroundColor: t.backgroundPrimary }]}>
      <View style={[s.top, { borderColor: t.border }]}>
        {profile.logo ? <Image source={{ uri: profile.logo }} resizeMode="contain" accessibilityLabel={`${profile.name} logo`} style={s.logo} /> : null}
        <Text accessibilityRole="header" style={[s.brand, { color: t.textPrimary }]}>{profile.name}</Text>
        <Text style={[s.text, s.grow, { color: t.textSecondary }]}>{data.appName}</Text>
        <Button label={settings ? 'Done' : 'Settings'} on={settings} onPress={() => setSettings(!settings)} t={t} />
      </View>
      {error ? <Text accessibilityRole="alert" style={[s.text, s.error, { color: t.statusError }]}>{error}</Text> : null}
      <View style={s.body}>
        <Area name="Sources" note="Cameras, NDI and media arrive with the switcher." t={t} style={s.side} />
        <View style={[s.center, { backgroundColor: SURROUND }]}>
          <Monitor name="Preview" t={tokens.dark} />
          <Monitor name="Program" t={tokens.dark} />
        </View>
        <View style={[s.side, s.area, { backgroundColor: t.backgroundSecondary, borderColor: t.border }]}>
          {settings ? <Settings data={data} run={run} t={t} /> : (
            <>
              <Text accessibilityRole="header" style={[s.heading, { color: t.textPrimary }]}>Properties</Text>
              <Text style={[s.text, { color: t.textSecondary }]}>Drawing and output settings arrive with Canvas.</Text>
            </>
          )}
        </View>
      </View>
      <Area name="Cue list" note="Scenes and cues arrive with show control." t={t} style={s.bottom} />
    </View>
  );
}

const s = StyleSheet.create({
  root: { flex: 1, padding: spacing.sm, gap: spacing.sm, overflow: 'hidden' },
  top: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm, paddingBottom: spacing.sm, borderBottomWidth: 1 },
  logo: { width: 32, height: 32 },
  brand: { fontFamily: title, fontWeight: '700', fontSize: 20 },
  heading: { fontFamily: title, fontWeight: '600', fontSize: 16 },
  text: { fontFamily: sans, fontSize: 13 },
  grow: { flex: 1 },
  error: { paddingHorizontal: spacing.xs },
  body: { flex: 1, flexDirection: 'row', gap: spacing.sm, minHeight: 0 },
  side: { width: 240 },
  center: { flex: 1, flexDirection: 'row', alignItems: 'center', minWidth: 0, gap: spacing.sm, padding: spacing.sm, borderRadius: radius.card },
  monitor: { flex: 1, minWidth: 0, gap: spacing.xs },
  screen: { aspectRatio: 16 / 9, backgroundColor: '#000000', alignItems: 'center', justifyContent: 'center' },
  area: { borderWidth: 1, borderRadius: radius.card, padding: spacing.sm, gap: spacing.sm },
  bottom: { height: 110 },
  settings: { gap: spacing.sm },
  field: { gap: spacing.xs },
  input: { fontFamily: sans, fontSize: 13, borderWidth: 1, borderRadius: radius.control, padding: spacing.sm },
  row: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.xs },
  button: { borderWidth: 1, borderRadius: radius.control, paddingVertical: spacing.xs, paddingHorizontal: spacing.sm, minHeight: 30, justifyContent: 'center' },
  swatch: { width: 30, height: 30, borderRadius: radius.pill, borderWidth: 3 },
});

AppRegistry.registerComponent('next', () => App);
AppRegistry.runApplication('next', { rootTag: document.getElementById('root') });
