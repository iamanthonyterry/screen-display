import { useEffect, useMemo, useReducer, useRef, useState } from 'react';
import { AppRegistry, Image, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { createCanvas, PENS } from './canvas/engine';
import { DrawingArea, Pick, TABS } from './canvas/panels';
import { Library, SceneBar } from './canvas/switcher';
import { CueList } from './canvas/show';
import { watchMonitors } from './monitors';
import { createBeat } from './beam-show';
import { sheet, sourcesIn } from './switcher';
import { Button, s as kit, sans, title } from './kit';
import tokens from './tokens';

const { radius, spacing } = tokens;
// Video is judged against neutral gray in both themes, so this does not follow the theme.
const SURROUND = '#171717';
const fill = { position: 'absolute', inset: 0, width: '100%', height: '100%' };

// A picture from the mixer.
function Monitor({ stream, label }) {
  const el = useRef(null);
  useEffect(() => { if (el.current && el.current.srcObject !== stream) el.current.srcObject = stream || null; }, [stream]);
  return <video ref={el} aria-label={label} autoPlay muted playsInline style={{ width: '100%', height: '100%', objectFit: 'contain', background: '#000' }} />;
}

// A press on the phone sheet puts that camera in Preview. The picture is 16:9 inside its box.
function pickPhone(e, ids) {
  const box = e.currentTarget.getBoundingClientRect();
  const w = Math.min(box.width, box.height * 16 / 9), h = w * 9 / 16;
  const x = (e.clientX - box.x - (box.width - w) / 2) / w, y = (e.clientY - box.y - (box.height - h) / 2) / h;
  if (x < 0 || x >= 1 || y < 0 || y >= 1) return;
  const { cols, rows } = sheet(ids.length), id = ids[Math.floor(y * rows) * cols + Math.floor(x * cols)];
  if (id) window.show.act({ t: 'preview', ref: 'phone:' + id });
}

// Preview, multiview or the phones, with the two ways to put Preview on Program.
function Below({ streams, show, phones, live, dark }) {
  const [view, setView] = useState('preview');
  const shown = view === 'phones' && !phones ? 'preview' : view;
  // the phone sheet is drawn only while someone looks at it
  useEffect(() => { window.show.beamView(shown === 'phones'); }, [shown]);
  const names = { preview: 'Preview', multiview: 'Multiview', phones: 'Phones' };
  return (
    <View style={st.below}>
      <View style={st.preview}>
        <View style={kit.line}>
          {Object.entries(names).filter(([v]) => v !== 'phones' || phones).map(([v, label]) => <Button key={v} label={label} on={shown === v} onPress={() => setView(v)} t={dark} />)}
        </View>
        <div style={{ flex: 1, minHeight: 0, cursor: shown === 'phones' ? 'pointer' : undefined }} onClick={shown === 'phones' ? e => pickPhone(e, phones) : undefined}>
          <Monitor label={names[shown]} stream={streams[shown]} />
        </div>
      </View>
      {live ? null : <View style={st.take}>
        <Button label="Cut" onPress={() => window.show.act({ t: 'cut' })} t={dark} />
        <Button label="Fade" onPress={() => window.show.act({ t: 'fade' })} t={dark} />
        <Pick label="Fade time" t={dark} value={show.fadeMs} onChange={ms => window.show.act({ t: 'fadeMs', ms: +ms })}
          options={[[250, '¼ s'], [500, '½ s'], [1000, '1 s'], [2000, '2 s']]} />
      </View>}
    </View>
  );
}

// A pen as a dot of its color; the eraser has no color, so it is a struck-through circle.
function PenDot({ pen, color, on, onPress }) {
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={pen.name} accessibilityState={{ selected: on }} aria-pressed={on} onPress={onPress}
      style={[st.pen, { borderColor: on ? '#FFFFFF' : 'transparent' }]}>
      <View style={[st.penDot, { backgroundColor: pen.eraser ? '#FFFFFF' : color }]}>
        {pen.eraser ? <View style={st.strike} /> : null}
      </View>
    </Pressable>
  );
}

// The Program picture and the surface you draw on. Plain elements: the engine draws into them.
function Stage({ els, c, engine, dark, covered, children }) {
  const ref = name => node => { els.current[name] = node; };
  // In full screen the panels are gone, so touch users get pens and a way out on the picture.
  // Not the browser's full screen, which Escape ends: the box is lifted over the page (a popover) and
  // the window is made full screen, so only the button here leaves it.
  const [full, setFull] = useState(false);
  const [tools, setTools] = useState(false);
  const [leaving, setLeaving] = useState(false); // the first tap on Exit; a second one leaves
  useEffect(() => {
    const el = els.current.screen, enter = () => setFull(true);
    el.addEventListener('draw-full', enter); // the F key
    return () => el.removeEventListener('draw-full', enter);
  }, []);
  useEffect(() => {
    if (!full) return;
    const el = els.current.screen;
    el.setAttribute('popover', 'manual'); // manual: Escape and outside clicks do not close it
    el.showPopover();
    window.show.drawFull(true);
    return () => { el.removeAttribute('popover'); window.show.drawFull(false); setTools(false); setLeaving(false); };
  }, [full]);
  useEffect(() => {
    if (!leaving) return;
    const timer = setTimeout(() => setLeaving(false), 3000);
    return () => clearTimeout(timer);
  }, [leaving]);
  return (
    <View style={[st.center, { backgroundColor: SURROUND }]}>
      <View style={kit.line}>
        <Text style={[kit.text, kit.grow, { color: '#C4C4C4' }]}>Program</Text>
        <Button label="Full screen" onPress={() => setFull(true)} t={dark} />
      </View>
      {/* Full screen uses this box, not the frame: the box is stretched over the window, and the frame must stay 16:9. */}
      <div ref={ref('screen')} style={{ flex: 1, minHeight: 0, display: 'flex', alignItems: 'center', justifyContent: 'center', containerType: 'size', ...(full ? { width: '100%', height: '100%', maxWidth: 'none', maxHeight: 'none', margin: 0, padding: 0, border: 'none', background: '#000' } : null) }}>
        <div ref={ref('frame')} style={{ position: 'relative', width: 'min(100cqw, 100cqh * 16 / 9)', aspectRatio: '16 / 9', background: '#000' }}>
          <video ref={ref('video')} autoPlay muted playsInline style={fill} />
          <div ref={ref('strip')} style={{ position: 'absolute', top: 0, bottom: 0, overflow: 'hidden', touchAction: 'none', cursor: 'crosshair' }}>
            <div style={{ ...fill, opacity: c?.hidden || covered ? 0 : 1, transition: 'opacity .25s' }}>
              <canvas ref={ref('committed')} style={fill} />
              <canvas ref={ref('live')} style={fill} />
            </div>
          </div>
          {full && c ? (
            <View style={[kit.row, st.floating]}>
              {tools ? (
                <>
                  {PENS.map((p, i) => <PenDot key={p.name} pen={p} color={p.custom ? c.customColor : p.color} on={c.pen === i} onPress={() => engine.run('pen' + i)} />)}
                  <Button label="Clear" onPress={() => engine.run('clear')} t={dark} />
                  <Button label={leaving ? 'Tap again to exit' : 'Exit full screen'} onPress={() => leaving ? setFull(false) : setLeaving(true)} t={dark} />
                </>
              ) : null}
              <Button label={tools ? 'Hide tools' : 'Show tools'} onPress={() => { setTools(!tools); setLeaving(false); }} t={dark} />
            </View>
          ) : null}
          {c?.toast ? <div role="status" style={{ position: 'absolute', top: 12, left: '50%', transform: 'translateX(-50%)', pointerEvents: 'none', background: 'rgba(0,0,0,.7)', color: '#fff', padding: '4px 12px', borderRadius: 999, font: '13px system-ui' }}>{c.toast}</div> : null}
        </div>
      </div>
      {children}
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

// The app downloads an update by itself and installs it on quit. It restarts only from this button.
function Updates({ t }) {
  const [version, setVersion] = useState('');
  const [status, setStatus] = useState(null);
  useEffect(() => {
    window.show.version().then(setVersion);
    window.show.updateStatus().then(s => setStatus(was => was || s));
    window.show.onUpdate(setStatus);
  }, []);
  const words = {
    checking: 'Checking…', downloading: `Downloading an update${status?.percent ? ` (${status.percent}%)` : ''}…`,
    current: 'This is the latest version.', ready: `Version ${status?.version} is ready. It installs when you quit.`,
    error: 'Could not check for updates.', dev: 'Updates work in the installed app only.',
  }[status?.state];
  return (
    <>
      <Text accessibilityRole="header" style={[kit.heading, { color: t.textPrimary }]}>Updates</Text>
      <Text accessibilityLiveRegion="polite" style={[kit.text, { color: t.textSecondary }]}>Version {version}. {words}</Text>
      <View style={kit.row}>
        <Button label="Check for updates" onPress={() => window.show.checkUpdate()} t={t} />
        {status?.state === 'ready' ? <Button label="Restart to update" onPress={() => window.show.installUpdate()} t={t} /> : null}
      </View>
    </>
  );
}

function Settings({ data, run, t }) {
  const { profile } = data;
  const [notices, setNotices] = useState('');
  const save = changes => run(() => window.show.saveProfile({ ...profile, ...changes }));
  return (
    <ScrollView contentContainerStyle={st.settings}>
      <Text accessibilityRole="header" style={[kit.heading, { color: t.textPrimary }]}>Organization</Text>
      <Field label="Organization name" value={profile.name} onSave={name => save({ name })} t={t} />
      <Field label="Output source name" value={profile.outputName} onSave={outputName => save({ outputName })} t={t} />
      <Text style={[kit.text, { color: t.textSecondary }]}>Receivers will see “{profile.outputName} Program” when NDI is on.</Text>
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
      <Updates t={t} />
      <View style={kit.row}><Button label={notices ? 'Hide licenses' : 'Licenses'} onPress={() => notices ? setNotices('') : window.show.notices().then(setNotices)} t={t} /></View>
      {notices ? <Text selectable style={[kit.text, { color: t.textSecondary }]}>{notices}</Text> : null}
    </ScrollView>
  );
}

// What a volunteer needs to know is wrong. A source gets three seconds to start, and a dropped frame
// is news for ten: the running total would stay red all service.
function useProblems(out, show) {
  const seen = useRef({ since: {}, dropped: 0, at: 0 });
  const [, tick] = useReducer(n => n + 1, 0);
  useEffect(() => { const timer = setInterval(tick, 1000); return () => clearInterval(timer); }, []);
  if (!out || !show) return [];
  const m = seen.current, now = Date.now(), since = {};
  const dropped = out.ndiStatus?.dropped || 0;
  if (dropped > m.dropped) m.at = now;
  m.dropped = dropped;
  const dark = sourcesIn(show.program, show.scenes).map(id => {
    const phone = id.startsWith('phone:'), x = show.sources.find(v => v.id === id);
    const ok = phone ? out.phones?.[id.slice(6)]?.live : id === 'beam' || !x || out.sources?.[id] === 'live';
    if (ok) return '';
    since[id] = m.since[id] || now;
    return now - since[id] < 3000 ? '' : `${phone ? 'The phone on Program' : x.name} is not showing`;
  });
  m.since = since;
  return [...out.errors, out.missing ? 'Screen not connected' : '', now - m.at < 10000 ? 'NDI is dropping frames' : '', ...dark].filter(Boolean);
}

function App() {
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [tab, setTab] = useState('Cues');
  const [c, setCanvas] = useState(null);
  const [out, setOut] = useState(null);
  const [show, setShow] = useState(null);
  const [streams, setStreams] = useState({});
  const els = useRef({}), engine = useRef(null);
  const [beam, setBeam] = useState(null);
  const [, redraw] = useReducer(n => n + 1, 0);
  const beat = useMemo(() => createBeat({ request: (route, body) => window.show.beamRequest(route, body), onChange: redraw }), []);
  useEffect(() => { window.show.beam().then(setBeam); window.show.onBeam(setBeam); }, []);
  const fail = e => setError(e.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, ''));
  const run = action => action().then(next => { setData(next); setError(''); }).catch(fail);
  useEffect(() => { window.show.onView(setData); run(window.show.state); }, []);
  const ready = !!data;
  useEffect(() => {
    if (!ready) return;
    let gone = false, stopWatching = null;
    window.show.canvasSettings().then(saved => {
      if (gone) return;
      engine.current = createCanvas(els.current, window.show, saved, setCanvas);
      window.engine = engine.current; // for the app's own test
      engine.current.onMidi(beat.midi);
      window.show.switcher().then(setShow);
      window.show.onSwitcher(setShow);
      stopWatching = watchMonitors(window.show, (name, stream) => {
        setStreams(all => ({ ...all, [name]: stream }));
        if (name === 'program') engine.current?.video(stream);
      });
    }).catch(fail);
    window.show.outputs().then(setOut).catch(fail);
    window.show.onOutputsChanged(setOut);
    return () => { gone = true; stopWatching?.(); engine.current?.dispose(); };
  }, [ready]);
  const problems = useProblems(out, show);
  if (!data) return <Text style={kit.text}>{error || 'Starting…'}</Text>;

  const { profile } = data;
  const t = { ...tokens[profile.theme], accent: tokens.accents[profile.accent] };
  const dark = { ...tokens.dark, accent: t.accent }; // the video surround is dark in both themes
  const panel = [st.side, st.area, { backgroundColor: t.backgroundSecondary, borderColor: t.border }];
  const setOutput = (kind, value) => window.show.setOutput(kind, value).then(setOut).catch(fail);
  const Tab = TABS[tab];
  const { live, override } = data;
  engine.current?.lock(live);
  const setRun = changes => run(() => window.show.run(changes));
  return (
    <View style={[st.root, { backgroundColor: t.backgroundPrimary }]}>
      <View style={[st.top, { borderColor: t.border }]}>
        {profile.logo ? <Image source={{ uri: profile.logo }} resizeMode="contain" accessibilityLabel={`${profile.name} logo`} style={st.logo} /> : null}
        <Text accessibilityRole="header" style={[st.brand, { color: t.textPrimary }]}>{profile.name}</Text>
        <Text style={[kit.text, kit.grow, { color: t.textSecondary }]} numberOfLines={1}>{data.appName}{show ? ` · ${show.name}` : ''}</Text>
        {problems.length ? <Text accessibilityRole="alert" numberOfLines={1} style={[kit.text, { color: t.statusError }]}>{problems.join(' · ')}</Text> : null}
        <Button label="Black" name="Black on all outputs" big={live} on={override === 'black'} onPress={() => run(() => window.show.panic('black'))} t={t} />
        <Button label="Logo" name="Logo on all outputs" big={live} on={override === 'logo'} onPress={() => run(() => window.show.panic('logo'))} t={t} />
        {override === 'test' ? <Button label="End test pattern" on onPress={() => run(() => window.show.panic('test'))} t={t} /> : null}
        <Button label="Clear" onPress={() => engine.current?.run('clear')} t={t} />
        <Button label="Undo" onPress={() => engine.current?.run('undo')} t={t} />
        <Button label={c?.hidden ? 'Show drawing' : 'Hide drawing'} on={c?.hidden} onPress={() => engine.current?.run('toggleHide')} t={t} />
        {live ? null : <Button label="Settings" on={tab === 'Settings'} onPress={() => setTab(tab === 'Settings' ? 'Cues' : 'Settings')} t={t} />}
        <Button label={live ? 'Build' : 'Live'} name={live ? 'Back to setting up' : 'Live: large controls, editing locked'} onPress={() => setRun({ live: !live })} t={t} />
      </View>
      {error ? <Text accessibilityRole="alert" style={[kit.text, st.error, { color: t.statusError }]}>{error}</Text> : null}
      {!data.setup && !live ? (
        <View style={[kit.row, st.error, { alignItems: 'center' }]}>
          <Text style={[kit.text, { color: t.textPrimary }]}>First time here: name your organization, choose your outputs, then check them with the test pattern.</Text>
          <Button label="Name it" onPress={() => setTab('Settings')} t={t} />
          <Button label="Choose outputs" onPress={() => setTab('Outputs')} t={t} />
          <Button label="Show test pattern" onPress={() => run(() => window.show.panic('test'))} t={t} />
          <Button label="Done" name="Finish setup" onPress={() => setRun({ setup: true })} t={t} />
        </View>
      ) : null}
      <View style={st.body}>
        <View style={[panel, live && { width: 300 }]}>
          <ScrollView contentContainerStyle={kit.stack}>
            {live ? (show ? <CueList show={show} live t={t} /> : null) : (
              <>
                {show ? <Library show={show} out={out} beam={beam} t={t} /> : null}
                {c ? <DrawingArea c={c} engine={engine.current} t={t} /> : null}
              </>
            )}
          </ScrollView>
        </View>
        <Stage els={els} c={c} engine={engine.current} dark={dark} covered={!!override}>
          {show ? <>{live ? null : <SceneBar show={show} t={dark} />}<Below streams={streams} show={show} phones={beam?.running && !live ? out?.sheet || [] : null} live={live} dark={dark} /></> : null}
        </Stage>
        {live ? null : <View style={panel}>
          <View style={kit.row}>{Object.keys(TABS).map(name => <Button key={name} label={name} on={tab === name} onPress={() => setTab(name)} t={t} />)}</View>
          {tab === 'Settings' ? <Settings data={data} run={run} t={t} /> : (
            <ScrollView contentContainerStyle={kit.stack}>
              {c && out && show ? <Tab show={show} beam={beam} beat={beat} c={c} engine={engine.current} out={out} setOutput={setOutput} outputName={profile.outputName} sound={data.sound} t={t} /> : null}
            </ScrollView>
          )}
        </View>}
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
  below: { flexDirection: 'row', gap: spacing.sm, height: '32%', minHeight: 150 },
  preview: { flex: 1, gap: spacing.xs, minWidth: 0 },
  take: { gap: spacing.xs, justifyContent: 'flex-end', width: 100 },
  floating: { position: 'absolute', left: spacing.sm, right: spacing.sm, bottom: spacing.sm, justifyContent: 'center', alignItems: 'center' },
  pen: { width: 44, height: 44, borderRadius: 22, borderWidth: 3, alignItems: 'center', justifyContent: 'center', backgroundColor: 'rgba(0,0,0,.55)' },
  penDot: { width: 30, height: 30, borderRadius: 15, borderWidth: 1, borderColor: '#8A8A8A', alignItems: 'center', justifyContent: 'center' },
  strike: { width: 30, height: 3, backgroundColor: '#C62828', transform: [{ rotate: '-45deg' }] },
  area: { borderWidth: 1, borderRadius: radius.card, padding: spacing.sm, gap: spacing.sm },
  settings: { gap: spacing.sm },
  field: { gap: spacing.xs },
  input: { fontFamily: sans, fontSize: 13, borderWidth: 1, borderRadius: radius.control, padding: spacing.sm },
  swatch: { width: 30, height: 30, borderRadius: radius.pill, borderWidth: 3 },
});

AppRegistry.registerComponent('next', () => App);
AppRegistry.runApplication('next', { rootTag: document.getElementById('root') });
