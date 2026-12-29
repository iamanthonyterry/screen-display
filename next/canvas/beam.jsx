// The Beam tab: phones as a light show, cameras, team picker and quiz.
import { useEffect, useState } from 'react';
import { Image, Text, View } from 'react-native';
import { health, showCheck, phoneName } from '../beam-show';
import { Pick, Input, Head, Note } from './panels';
import { Button, s } from '../kit';

let failed = () => {}; // the panel shows what the server refused
const ask = (route, body = {}) => window.show.beamRequest(route, body).then(r => { failed(r.ok ? '' : r.error || 'That did not work.'); return r; });
// a field left as it was changes nothing
const changed = save => e => { if (e.target.value !== e.target.defaultValue) save(e.target.value); };
const LETTERS = ['A', 'B', 'C', 'D'];
const settings = beam => beam.info?.settings || {};

// Buttons where one of a few is picked.
const Choice = ({ label, value, options, onPick, t }) => (
  <View style={s.stack}>
    {label ? <Note t={t}>{label}</Note> : null}
    <View style={s.row}>{options.map(([v, l]) => <Button key={String(v)} label={l} name={label ? `${label}: ${l}` : l} on={value === v} onPress={() => onPick(v)} t={t} />)}</View>
  </View>
);

function Show({ beam, beat, t }) {
  const b = beat.state, set = settings(beam);
  return (
    <>
      <Head t={t}>Tempo</Head>
      <View style={s.line}>
        <Button label="−" name="Slower" onPress={() => beat.setBpm(b.bpm - 1)} t={t} />
        <Input t={t} label="BPM" type="number" min="40" max="220" key={'bpm' + b.bpm} defaultValue={b.follow && b.clockBpm ? Math.round(b.clockBpm) : b.bpm} disabled={b.follow} onBlur={changed(beat.setBpm)} />
        <Button label="+" name="Faster" onPress={() => beat.setBpm(b.bpm + 1)} t={t} />
      </View>
      {b.follow ? null : (
        <View style={s.row}>
          <Button label="Start beats" onPress={() => beat.start()} t={t} />
          <Button label="Tap tempo" onPress={() => beat.tap()} t={t} />
          <Button label="Calibrate" onPress={() => beat.calibrate()} t={t} />
        </View>
      )}
      <View style={s.row}>
        <Button label="Stop" name="Stop beats" onPress={() => beat.stop()} t={t} />
        <Button label="Blink all" onPress={() => ask('command', { action: 'blinkLight' })} t={t} />
      </View>
      <Note t={t}>{b.status}</Note>
      <Input t={t} label="Length (s)" type="number" min="3" max="600" value={b.length} onChange={e => beat.set({ length: +e.target.value })} />
      <Input t={t} label="Lead-in (s)" type="number" min="1" max="15" value={b.lead} onChange={e => beat.set({ lead: +e.target.value })} />
      <label style={{ display: 'flex', flexDirection: 'column', gap: 4, font: '13px system-ui, sans-serif', color: t.textSecondary }}>
        Beat list (ms)
        <textarea rows="3" spellCheck="false" value={b.custom ?? beat.beats().join(', ')} onChange={e => beat.set({ custom: e.target.value })}
          style={{ font: '12px ui-monospace, monospace', color: t.textPrimary, background: t.surface, border: `1px solid ${t.border}`, borderRadius: 8 }} />
      </label>
      {b.custom === null ? null : <View style={s.row}><Button label="Rebuild from BPM" onPress={() => beat.set({ custom: null })} t={t} /></View>}

      <Head t={t}>Lighting</Head>
      <Pick t={t} label="Flash length" value={b.flashLength} onChange={v => beat.set({ flashLength: v === 'fixed' ? v : +v })}
        options={[[0.125, '1/8 beat'], [0.25, '1/4 beat'], [0.5, '1/2 beat'], [0.75, '3/4 beat'], [1, 'Full beat'], ['fixed', 'Fixed time']]} />
      {b.flashLength === 'fixed' ? <Input t={t} label="On (ms)" type="number" min="30" max="2500" value={b.onMs} onChange={e => beat.set({ onMs: +e.target.value })} /> : null}
      <Choice t={t} label="Flashes per beat" value={b.flashes} options={[[1, '1'], [2, '2'], [4, '4']]} onPick={flashes => beat.set({ flashes })} />
      <Choice t={t} label="Phone light" value={set.lightMode} options={[['auto', 'Auto'], ['screen', 'Screen only']]} onPick={mode => ask('lightmode', { mode })} />
      <Choice t={t} label="Pattern" value={set.pattern} options={[['all', 'All'], ['alternate', 'Alternate'], ['rolling', 'Rolling'], ['random', 'Random']]} onPick={pattern => ask('pattern', { pattern })} />
      <Choice t={t} label="Screen color" value={set.color} options={[['white', 'White'], ['warm', 'Warm'], ['red', 'Red'], ['blue', 'Blue']]} onPick={color => ask('color', { color })} />

      <Head t={t}>MIDI</Head>
      <Input t={t} label="Follow MIDI clock" type="checkbox" checked={b.follow} onChange={e => beat.setFollow(e.target.checked)} />
      <Input t={t} label="Flash on MIDI notes" type="checkbox" checked={b.notes} onChange={e => beat.set({ notes: e.target.checked })} />
      <Note t={t}>{b.clockBpm ? `Clock ${b.clockBpm.toFixed(1)} BPM, ${b.running ? 'running' : 'stopped'}` : 'The input is chosen under Controls. A note bound there does not also flash.'}</Note>
    </>
  );
}

function Phone({ m, out, t }) {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState(''), [group, setGroup] = useState('');
  const video = out.phones?.[m.id];
  const detail = [!m.online ? 'offline' : video?.live ? `${video.w}×${video.h}` : null, m.group != null ? `group ${m.group}` : null, m.caps?.hidden ? 'hidden' : null].filter(Boolean).join(' · ');
  return (
    <View style={s.stack}>
      <View style={s.line}>
        <Text style={[s.text, s.grow, { color: t.textPrimary }]}>{phoneName(m)}{'\n'}<Text style={{ color: t.textSecondary }}>{detail || 'connected'}</Text></Text>
        {video?.live ? <Button label="Preview" name={`Preview ${phoneName(m)}`} onPress={() => window.show.act({ t: 'preview', ref: 'phone:' + m.id })} t={t} /> : null}
        <Button label="Edit" name={`Edit ${phoneName(m)}`} on={open} onPress={() => { setName(m.name || ''); setGroup(m.group ?? ''); setOpen(!open); }} t={t} />
      </View>
      {open ? (
        <>
          <Input t={t} label="Name" maxLength="24" value={name} onChange={e => setName(e.target.value)} />
          <Input t={t} label="Group" type="number" min="0" max="999" value={group} onChange={e => setGroup(e.target.value)} />
          <View style={s.row}>
            <Button label="Save" name={`Save ${phoneName(m)}`} onPress={() => ask('device', { id: m.id, name, group: String(group) }).then(r => r.ok && setOpen(false))} t={t} />
            <Button label="Flip camera" onPress={() => ask('command', { id: m.id, action: 'flip' })} t={t} />
          </View>
        </>
      ) : null}
    </View>
  );
}

function Phones({ beam, out, t }) {
  const set = settings(beam);
  const offline = beam.devices.filter(m => !m.online).length;
  return (
    <>
      <Choice t={t} label="Phone video" value={set.video || 'off'} options={[['off', 'Light only'], ['on', 'Light + video']]} onPick={video => ask('video', { video })} />
      <Choice t={t} label="Video quality" value={set.quality} options={[['low', 'Low'], ['medium', 'Medium'], ['high', 'High']]} onPick={quality => ask('quality', { quality })} />
      {health(beam.devices, { mode: beam.mode, lightMode: set.lightMode }).map(line => <Text key={line} style={[s.text, { color: t.statusError }]}>{line}</Text>)}
      {offline ? <View style={s.row}><Button label="Remove offline phones" onPress={() => ask('prune')} t={t} /></View> : null}
      {beam.devices.length ? beam.devices.map(m => <Phone key={m.id} m={m} out={out} t={t} />) : <Note t={t}>No phones yet. Scan the code above.</Note>}
    </>
  );
}

function Teams({ beam, t }) {
  const teams = beam.teams || { count: 4, names: [], teams: [] };
  const config = (count, names) => ask('teams/config', { count, names: Array.from({ length: count }, (_, i) => names[i] || `Team ${i + 1}`) });
  return (
    <>
      <Head t={t}>Team picker</Head>
      <Input t={t} label="Teams" type="number" min="2" max="12" key={'n' + teams.count} defaultValue={teams.count} onBlur={changed(v => config(Math.min(12, Math.max(2, Math.round(+v) || 4)), teams.names))} />
      {Array.from({ length: teams.count }, (_, i) => (
        <Input key={i + (teams.names[i] || '')} t={t} label={`Name ${i + 1}`} maxLength="24" defaultValue={teams.names[i] || `Team ${i + 1}`}
          onBlur={changed(v => config(teams.count, teams.names.map((n, j) => j === i ? v : n)))} />
      ))}
      <View style={s.row}><Button label="Shuffle teams" onPress={() => ask('teams/shuffle')} t={t} /></View>
      {teams.dealt ? teams.teams.map(x => (
        <Text key={x.number} style={[s.text, { color: t.textPrimary }]}>#{x.number} {x.name}{'\n'}<Text style={{ color: t.textSecondary }}>{x.members.map(m => m.name).join(', ') || 'No phones yet'}</Text></Text>
      )) : <Note t={t}>Press Shuffle teams to assign phones.</Note>}
    </>
  );
}

const blank = () => ({ text: '', options: ['', '', '', ''], correct: 0 });
let kept = null; // unsaved questions stay when another tab is opened

// Empty answers are dropped, and the correct one keeps pointing at the same answer.
const cleaned = draft => draft.map(q => {
  const filled = q.options.map((text, i) => [text.trim(), i]).filter(([text]) => text);
  return { text: q.text.trim(), options: filled.map(x => x[0]), correct: Math.max(0, filled.findIndex(x => x[1] === q.correct)) };
});

function Quiz({ beam, t }) {
  const q = beam.quiz || { questions: [] };
  const [draft, setDraft] = useState(kept);
  const edit = next => { kept = next; setDraft(next); };
  const list = draft || (q.questions?.length ? q.questions.map(x => ({ ...x, options: [0, 1, 2, 3].map(i => x.options[i] || '') })) : [blank()]);
  const change = (i, patch) => edit(list.map((x, j) => j === i ? { ...x, ...patch } : x));
  const op = name => ask('quiz', { op: name });
  const last = q.index + 1 >= q.total;
  return (
    <>
      <Head t={t}>Quiz</Head>
      {q.active ? (
        <>
          <Note t={t}>{q.phase === 'scores' ? 'Scoreboard' : `Question ${q.index + 1} of ${q.total} · ${q.answered} answered`}</Note>
          {q.phase !== 'scores' && q.question ? [<Text key="q" style={[s.text, { color: t.textPrimary }]}>{q.question.text}</Text>,
            ...q.question.options.map((o, i) => <Note key={i} t={t}>{LETTERS[i]}. {o}: {q.counts?.[i] || 0}{q.phase === 'revealed' && q.question.correct === i ? ' ✓' : ''}</Note>)] : null}
          {q.phase === 'scores' ? (q.scores || []).map((r, i) => <Note key={i} t={t}>{i + 1}. {r.name}: {r.score}</Note>) : null}
          <View style={s.row}>
            {q.phase === 'question' ? <Button label="Reveal answer" onPress={() => op('reveal')} t={t} /> : null}
            {q.phase === 'scores' && last ? null : <Button label={last ? 'Show scoreboard' : 'Next question'} onPress={() => op('next')} t={t} />}
            <Button label="Scoreboard" onPress={() => op('scores')} t={t} />
            <Button label="End quiz" onPress={() => op('end')} t={t} />
          </View>
        </>
      ) : (
        <>
          {list.map((x, i) => (
            <View key={i} style={s.stack}>
              <Input t={t} label={`Question ${i + 1}`} maxLength="300" value={x.text} onChange={e => change(i, { text: e.target.value })} />
              {x.options.map((o, j) => <Input key={j} t={t} label={LETTERS[j]} maxLength="120" value={o} onChange={e => change(i, { options: x.options.map((v, k) => k === j ? e.target.value : v) })} />)}
              <Pick t={t} label="Correct answer" value={x.correct} onChange={v => change(i, { correct: +v })} options={LETTERS.map((l, j) => [j, l])} />
              <View style={s.row}><Button label="Remove" name={`Remove question ${i + 1}`} onPress={() => edit(list.length > 1 ? list.filter((_, j) => j !== i) : [blank()])} t={t} /></View>
            </View>
          ))}
          <View style={s.row}>
            <Button label="Add question" onPress={() => edit([...list, blank()])} t={t} />
            <Button label="Save questions" onPress={() => ask('quiz', { op: 'save', questions: cleaned(list) }).then(r => r.ok && edit(null))} t={t} />
            {q.questions?.length && !draft ? <Button label="Start quiz" onPress={() => op('start')} t={t} /> : null}
          </View>
        </>
      )}
    </>
  );
}

function Setup({ beam, out, show, t }) {
  const [pin, setPin] = useState(''), [note, setNote] = useState(''), [rows, setRows] = useState(null);
  const set = changes => window.show.setBeam(changes);
  const run = async () => setRows(showCheck({ beam, out, show, network: await window.show.localNetwork() }));
  return (
    <>
      <Head t={t}>Join code on the picture</Head>
      <Choice t={t} value={beam.qr.mode} options={[['off', 'Off'], ['corner', 'Corner'], ['full', 'Full screen']]} onPick={mode => set({ mode })} />
      {beam.qr.mode === 'corner' ? (
        <>
          <Pick t={t} label="Corner" value={beam.qr.corner} onChange={corner => set({ corner })} options={[['br', 'Bottom right'], ['bl', 'Bottom left'], ['tr', 'Top right'], ['tl', 'Top left']]} />
          <Pick t={t} label="Size" value={beam.qr.size} onChange={size => set({ size })} options={[['small', 'Small'], ['medium', 'Medium'], ['large', 'Large']]} />
          <Input t={t} label="Caption" maxLength="28" key={beam.qr.caption} defaultValue={beam.qr.caption} onBlur={changed(caption => set({ caption }))} />
          <Input t={t} label="Show address" type="checkbox" checked={beam.qr.showUrl} onChange={e => set({ showUrl: e.target.checked })} />
        </>
      ) : null}

      <Head t={t}>Show check</Head>
      <View style={s.row}><Button label={rows ? 'Check again' : 'Run show check'} onPress={run} t={t} /></View>
      {rows?.map(([title, ok, text]) => (
        <Text key={title} style={[s.text, { color: ok ? t.textPrimary : t.statusError }]}>{ok ? '✓' : '✕'} {title}{'\n'}<Text style={{ color: t.textSecondary }}>{text}</Text></Text>
      ))}
      {rows?.some(r => r[0] === 'Local Network permission' && !r[1]) ? <View style={s.row}><Button label="Open network settings" onPress={window.show.networkSettings} t={t} /></View> : null}

      <Head t={t}>Host PIN</Head>
      <Note t={t}>{beam.info?.locked ? 'A PIN is set. Other devices need it to control the show.' : 'No PIN. Only this computer can control the show.'}</Note>
      <Input t={t} label="New PIN" type="password" inputMode="numeric" maxLength="8" value={pin} onChange={e => setPin(e.target.value)} />
      <View style={s.row}><Button label="Set PIN" onPress={() => ask('lock', { pin }).then(r => { setPin(''); setNote(r.ok ? 'PIN saved' : r.error); })} t={t} /></View>
      {note ? <Note t={t}>{note}</Note> : null}

      <Certificate beam={beam} t={t} />
    </>
  );
}

// The organization's own certificate. Phones join encrypted and install nothing.
function Certificate({ beam, t }) {
  const [domain, setDomain] = useState(''), [note, setNote] = useState('');
  const { domain: current, expires, error } = beam.cert;
  const days = Math.floor((expires - Date.now()) / 86_400_000);
  const good = current && !error;
  const say = action => action.then(r => setNote(r.ok ? 'Saved' : r.error), e => setNote(e.message));
  return (
    <>
      <Head t={t}>Certificate</Head>
      <Note t={t}>{good ? `Phones join at ${current}. Good until ${new Date(expires).toLocaleDateString()}.`
        : 'Phones need a certificate from a public authority for a domain your organization owns. Point that domain at this computer’s network address.'}</Note>
      {good && days < 30 ? <Text accessibilityRole="alert" style={[s.text, { color: t.statusError }]}>The certificate expires in {days} day{days === 1 ? '' : 's'}. Upload a new one.</Text> : null}
      {error ? <Text accessibilityRole="alert" style={[s.text, { color: t.statusError }]}>{error}</Text> : null}
      <Input t={t} label="Domain" placeholder={current || 'show.example.com'} value={domain} onChange={e => setDomain(e.target.value)} />
      <View style={s.row}>
        <Button label="Upload certificate" onPress={() => say(window.show.beamDomain(domain.trim() || current))} t={t} />
        {current ? <Button label="Remove certificate" onPress={() => window.confirm('Remove the certificate? Phones cannot join until you upload one again.') && say(window.show.removeCertificate())} t={t} /> : null}
      </View>
      {note ? <Note t={t}>{note}</Note> : null}
    </>
  );
}

export function Beam({ beam, beat, out, show, t }) {
  const [part, setPart] = useState('Show');
  const [refused, setRefused] = useState('');
  failed = setRefused;
  useEffect(() => { if (beam?.mode !== 'show') beat.halt(); }, [beam?.mode]);
  if (!beam) return null;
  const online = beam.devices.filter(m => m.online).length;
  return (
    <>
      <Input t={t} label="Beam (phones)" type="checkbox" checked={beam.qr.on} onChange={e => window.show.setBeamOn(e.target.checked)} />
      {[beam.error, refused].filter(Boolean).map(e => <Text key={e} accessibilityRole="alert" style={[s.text, { color: t.statusError }]}>{e}</Text>)}
      {!beam.running ? <><Note t={t}>{beam.qr.on && !beam.error ? 'Starting…' : 'Phones on the same Wi‑Fi join by scanning a code.'}</Note><Certificate beam={beam} t={t} /></> : (
        <>
          <Note t={t}>{online} phone{online === 1 ? '' : 's'}{beam.devices.length > online ? ` · ${beam.devices.length - online} offline` : ''}</Note>
          {beam.qrImage ? <Image source={{ uri: beam.qrImage }} accessibilityLabel="Phone join code" style={{ width: 140, height: 140 }} /> : null}
          <Text selectable style={[s.text, { color: t.textPrimary }]}>{beam.setupUrl}</Text>
          <Choice t={t} label="Mode" value={beam.mode} options={[['show', 'Light show'], ['teams', 'Team picker'], ['quiz', 'Quiz']]} onPick={mode => ask('mode', { mode })} />
          {beam.mode === 'show' ? null : <View style={s.row}><Button label="Put this screen in Preview" onPress={() => window.show.act({ t: 'preview', ref: 'beam' })} t={t} /></View>}
          <Choice t={t} value={part} options={[['Show', { show: 'Tempo and light', teams: 'Teams', quiz: 'Questions' }[beam.mode]], ['Phones', 'Phone list'], ['Setup', 'Setup']]} onPick={setPart} />
          {part === 'Phones' ? <Phones beam={beam} out={out} t={t} />
            : part === 'Setup' ? <Setup beam={beam} out={out} show={show} t={t} />
              : beam.mode === 'teams' ? <Teams beam={beam} t={t} /> : beam.mode === 'quiz' ? <Quiz beam={beam} t={t} /> : <Show beam={beam} beat={beat} t={t} />}
        </>
      )}
    </>
  );
}
