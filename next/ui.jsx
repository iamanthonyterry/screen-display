import { useEffect, useRef, useState } from 'react';
import { AppRegistry, Image, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { createCanvas, PENS } from './canvas/engine';
import { Sources, TABS } from './canvas/panels';
import { Button, s as kit, sans, title } from './kit';
import tokens from './tokens';

const { radius, spacing } = tokens;
// Video is judged against neutral gray in both themes, so this does not follow the theme.
const SURROUND = '#171717';
const fill = { position: 'absolute', inset: 0, width: '100%', height: '100%' };

// The Program picture and the surface you draw on. Plain elements: the engine draws into them.
function Stage({ els, c, engine }) {
  const ref = name => node => { els.current[name] = node; };
  // In full screen the panels are gone, so touch users get pens and a way out on the picture.
  const [full, setFull] = useState(false);
  useEffect(() => {
    const sync = () => setFull(!!document.fullscreenElement);
    document.addEventListener('fullscreenchange', sync);
    return () => document.removeEventListener('fullscreenchange', sync);
  }, []);
  return (
    <View style={[st.center, { backgroundColor: SURROUND }]}>
      <View style={kit.line}>
        <Text style={[kit.text, kit.grow, { color: '#C4C4C4' }]}>Program</Text>
        <Button label="Full screen" onPress={() => els.current.screen.requestFullscreen()} t={tokens.dark} />
      </View>
      {/* Full screen uses this box, not the frame: the browser stretches the full-screen element, and the frame must stay 16:9. */}
      <div ref={ref('screen')} style={{ flex: 1, minHeight: 0, display: 'flex', alignItems: 'center', justifyContent: 'center', containerType: 'size', background: full ? '#000' : undefined }}>
        <div ref={ref('frame')} style={{ position: 'relative', width: 'min(100cqw, 100cqh * 16 / 9)', aspectRatio: '16 / 9', background: '#000' }}>
          <div ref={ref('strip')} style={{ position: 'absolute', top: 0, bottom: 0, overflow: 'hidden', touchAction: 'none', cursor: 'crosshair' }}>
            <video ref={ref('video')} autoPlay muted playsInline style={fill} />
            <div style={{ ...fill, opacity: c?.hidden ? 0 : 1, transition: 'opacity .25s' }}>
              <canvas ref={ref('committed')} style={fill} />
              <canvas ref={ref('live')} style={fill} />
            </div>
          </div>
          {c?.bgMode === 'camera' && !c.live ? <div style={{ ...fill, pointerEvents: 'none', display: 'flex', alignItems: 'center', justifyContent: 'center', color: '#C4C4C4', font: '13px system-ui' }}>No video source. Choose one under Sources.</div> : null}
          {full && c ? (
            <View style={[kit.row, st.floating]}>
              {PENS.map((p, i) => <Button key={p.name} label={p.name} on={c.pen === i} onPress={() => engine.run('pen' + i)} t={tokens.dark} />)}
              <Button label="Clear" onPress={() => engine.run('clear')} t={tokens.dark} />
              <Button label="Exit full screen" onPress={() => document.exitFullscreen()} t={tokens.dark} />
            </View>
          ) : null}
          {c?.toast ? <div role="status" style={{ position: 'absolute', top: 12, left: '50%', transform: 'translateX(-50%)', pointerEvents: 'none', background: 'rgba(0,0,0,.7)', color: '#fff', padding: '4px 12px', borderRadius: 999, font: '13px system-ui' }}>{c.toast}</div> : null}
        </div>
      </div>
    </View>
  );
}

function Field({ label, value, onSave, t }) {
  const [text, setText] = useState(value);
  useEffect(() => setText(value), [value]);
  return (
    <View style={st.field}>
      <Text style={[kit.text, { color: t.textSecondary }]}>{label}</Text>
      <TextInput accessibilityLabel={label} value={text} onChangeText={setText} onBlur={() => onSave(text)}
        onSubmitEditing={() => onSave(text)} style={[st.input, { color: t.textPrimary, backgroundColor: t.surface, borderColor: t.border }]} />
    </View>
  );
}

function Settings({ data, run, t }) {
  const { profile } = data;
  const save = changes => run(() => window.show.saveProfile({ ...profile, ...changes }));
  return (
    <ScrollView contentContainerStyle={st.settings}>
      <Text accessibilityRole="header" style={[kit.heading, { color: t.textPrimary }]}>Organization</Text>
      <Field label="Organization name" value={profile.name} onSave={name => save({ name })} t={t} />
      <Field label="Output source name" value={profile.outputName} onSave={outputName => save({ outputName })} t={t} />
      <Text style={[kit.text, { color: t.textSecondary }]}>Receivers will see “{profile.outputName} Program” when NDI or Syphon is on.</Text>
      <Text style={[kit.text, { color: t.textSecondary }]}>Accent color</Text>
      <View style={kit.row}>
        {Object.entries(tokens.accents).map(([key, hex]) => (
          <Pressable key={key} accessibilityRole="button" accessibilityLabel={`${key} accent`} accessibilityState={{ selected: profile.accent === key }}
            onPress={() => save({ accent: key })} style={[st.swatch, { backgroundColor: hex, borderColor: profile.accent === key ? t.textPrimary : 'transparent' }]} />
        ))}
      </View>
      <View style={kit.row}>
        <Button label="Dark" on={profile.theme === 'dark'} onPress={() => save({ theme: 'dark' })} t={t} />
        <Button label="Light" on={profile.theme === 'light'} onPress={() => save({ theme: 'light' })} t={t} />
      </View>
      <View style={kit.row}>
        <Button label="Choose logo" onPress={() => run(window.show.chooseLogo)} t={t} />
        {profile.logo ? <Button label="Remove logo" onPress={() => save({ logo: '' })} t={t} /> : null}
      </View>
      <View style={kit.row}>
        <Button label="Export profile" onPress={() => run(window.show.exportProfile)} t={t} />
        <Button label="Import profile" onPress={() => run(window.show.importProfile)} t={t} />
      </View>
      <Text style={[kit.text, { color: t.textSecondary }]}>
        {data.imported ? `${data.imported} Canvas settings carried over from the earlier version.` : 'No earlier Canvas settings were found.'}
      </Text>
    </ScrollView>
  );
}

function App() {
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [tab, setTab] = useState('Pens');
  const [c, setCanvas] = useState(null);
  const [out, setOut] = useState(null);
  const els = useRef({}), engine = useRef(null);
  const fail = e => setError(e.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, ''));
  const run = action => action().then(next => { setData(next); setError(''); }).catch(fail);
  useEffect(() => { run(window.show.state); }, []);
  const ready = !!data;
  useEffect(() => {
    if (!ready) return;
    let gone = false;
    window.show.canvasSettings().then(saved => {
      if (gone) return;
      engine.current = createCanvas(els.current, window.show, saved, setCanvas);
      window.engine = engine.current; // for the app's own test
    }).catch(fail);
    window.show.outputs().then(setOut).catch(fail);
    window.show.onOutputsChanged(setOut);
    return () => { gone = true; engine.current?.dispose(); };
  }, [ready]);
  if (!data) return <Text style={kit.text}>{error || 'Starting…'}</Text>;

  const { profile } = data;
  const t = { ...tokens[profile.theme], accent: tokens.accents[profile.accent] };
  const panel = [st.side, st.area, { backgroundColor: t.backgroundSecondary, borderColor: t.border }];
  const setOutput = (kind, value) => window.show.setOutput(kind, value).then(setOut).catch(fail);
  const Tab = TABS[tab];
  return (
    <View style={[st.root, { backgroundColor: t.backgroundPrimary }]}>
      <View style={[st.top, { borderColor: t.border }]}>
        {profile.logo ? <Image source={{ uri: profile.logo }} resizeMode="contain" accessibilityLabel={`${profile.name} logo`} style={st.logo} /> : null}
        <Text accessibilityRole="header" style={[st.brand, { color: t.textPrimary }]}>{profile.name}</Text>
        <Text style={[kit.text, kit.grow, { color: t.textSecondary }]}>{data.appName}</Text>
        <Button label="Clear" onPress={() => engine.current?.run('clear')} t={t} />
        <Button label="Undo" onPress={() => engine.current?.run('undo')} t={t} />
        <Button label={c?.hidden ? 'Show drawing' : 'Hide drawing'} on={c?.hidden} onPress={() => engine.current?.run('toggleHide')} t={t} />
        <Button label="Settings" on={tab === 'Settings'} onPress={() => setTab(tab === 'Settings' ? 'Pens' : 'Settings')} t={t} />
      </View>
      {error ? <Text accessibilityRole="alert" style={[kit.text, st.error, { color: t.statusError }]}>{error}</Text> : null}
      <View style={st.body}>
        <View style={panel}>{c ? <Sources c={c} engine={engine.current} t={t} /> : null}</View>
        <Stage els={els} c={c} engine={engine.current} />
        <View style={panel}>
          <View style={kit.row}>{Object.keys(TABS).map(name => <Button key={name} label={name} on={tab === name} onPress={() => setTab(name)} t={t} />)}</View>
          {tab === 'Settings' ? <Settings data={data} run={run} t={t} /> : (
            <ScrollView contentContainerStyle={kit.stack}>
              {c && out ? <Tab c={c} engine={engine.current} out={out} setOutput={setOutput} outputName={profile.outputName} t={t} /> : null}
            </ScrollView>
          )}
        </View>
      </View>
    </View>
  );
}

const st = StyleSheet.create({
  root: { flex: 1, padding: spacing.sm, gap: spacing.sm, overflow: 'hidden' },
  top: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm, paddingBottom: spacing.sm, borderBottomWidth: 1 },
  logo: { width: 32, height: 32 },
  brand: { fontFamily: title, fontWeight: '700', fontSize: 20 },
  error: { paddingHorizontal: spacing.xs },
  body: { flex: 1, flexDirection: 'row', gap: spacing.sm, minHeight: 0 },
  side: { width: 240 },
  center: { flex: 1, minWidth: 0, gap: spacing.xs, padding: spacing.sm, borderRadius: radius.card },
  floating: { position: 'absolute', left: spacing.sm, right: spacing.sm, bottom: spacing.sm, justifyContent: 'center' },
  area: { borderWidth: 1, borderRadius: radius.card, padding: spacing.sm, gap: spacing.sm },
  settings: { gap: spacing.sm },
  field: { gap: spacing.xs },
  input: { fontFamily: sans, fontSize: 13, borderWidth: 1, borderRadius: radius.control, padding: spacing.sm },
  swatch: { width: 30, height: 30, borderRadius: radius.pill, borderWidth: 3 },
});

AppRegistry.registerComponent('next', () => App);
AppRegistry.runApplication('next', { rootTag: document.getElementById('root') });
