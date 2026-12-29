// The controls around the Program picture. They only read the engine's state and call it.
import { useEffect, useState } from 'react';
import { Image, ScrollView, Text, View } from 'react-native';
import { Cues, Show } from './show';
import { PENS, WEB_TOOLS, ACTIONS, noteName } from './engine';
import { phoneName } from '../beam-show';
import { Button, s } from '../kit';
import { Beam } from './beam';

const field = t => ({ font: '13px system-ui, sans-serif', color: t.textPrimary, background: t.surface, border: `1px solid ${t.border}`, borderRadius: 8, padding: 6, minWidth: 0 });

export function Pick({ label, value, options, onChange, t }) {
  return (
    <label style={{ display: 'flex', flexDirection: 'column', gap: 4, font: '13px system-ui, sans-serif', color: t.textSecondary }}>
      {label}
      <select value={String(value)} onChange={e => onChange(e.target.value)} style={field(t)}>
        {options.map(([v, l]) => <option key={String(v)} value={String(v)}>{l}</option>)}
      </select>
    </label>
  );
}
export function Input({ label, t, ...props }) {
  return (
    <label style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, font: '13px system-ui, sans-serif', color: t.textSecondary }}>
      {label}
      <input style={props.type === 'checkbox' ? undefined : field(t)} {...props} />
    </label>
  );
}
export const Head = ({ children, t }) => <Text accessibilityRole="header" style={[s.heading, { color: t.textPrimary }]}>{children}</Text>;
export const Note = ({ children, t }) => <Text style={[s.text, { color: t.textSecondary }]}>{children}</Text>;

export function DrawingArea({ c, engine, t }) {
  const set = engine.set;
  return (
    <>
      <Head t={t}>Drawing area</Head>
      <Pick t={t} label="Width" value={c.areaWidth} onChange={v => set('areaWidth', +v)} options={[[1, 'Full screen'], [0.5, '1/2 width'], [0.3333333, '1/3 width']]} />
      {c.areaWidth < 1 ? <Pick t={t} label="Position" value={c.areaSide} onChange={v => set('areaSide', v)} options={[['right', 'Right'], ['center', 'Center'], ['left', 'Left']]} /> : null}
      <Input t={t} label="Show notices" type="checkbox" checked={c.notify} onChange={e => set('notify', e.target.checked)} />
    </>
  );
}

function Pens({ c, engine, t }) {
  return (
    <>
      <View style={s.row}>
        {PENS.map((p, i) => (
          <Button key={p.name} label={p.name} on={c.pen === i} onPress={() => engine.run('pen' + i)} t={t}
            swatch={p.eraser ? null : p.custom ? c.customColor : p.color} />
        ))}
      </View>
      <Pick t={t} label="Shape" value={c.shape} onChange={v => engine.set('shape', v)} options={[['', 'Freehand'], ['line', 'Line'], ['arrow', 'Arrow'], ['box', 'Box'], ['circle', 'Circle']]} />
      <View style={s.row}><Button label="Spotlight" on={c.spot} onPress={() => engine.run('spotlight')} t={t} /></View>
      <Input t={t} label="Custom color" type="color" value={c.customColor} onChange={e => engine.set('customColor', e.target.value)} />
      <Input t={t} label="Size" type="range" min="0.5" max="3" step="0.1" value={c.size} onChange={e => engine.set('size', +e.target.value)} />
    </>
  );
}

// Beam's pictures, offered wherever a source can be chosen.
export const beamInputs = beam => beam?.running ? [['beam', 'Beam screen'], ...beam.devices.map(m => ['phone:' + m.id, phoneName(m)])] : [];

// Names appear once any camera has been opened; the microphone is never asked for.
function useSpeakers() {
  const [list, setList] = useState([]);
  useEffect(() => {
    const look = () => navigator.mediaDevices.enumerateDevices().then(all => setList(all.filter(d => d.kind === 'audiooutput' && d.deviceId !== 'default').map((d, i) => [d.deviceId, d.label || `Speaker ${i + 1}`])));
    look();
    navigator.mediaDevices.addEventListener('devicechange', look);
    return () => navigator.mediaDevices.removeEventListener('devicechange', look);
  }, []);
  return list;
}

function Outputs({ out, show, beam, setOutput, outputName, sound, mac, t }) {
  const speakers = useSpeakers();
  const routes = [['program', 'Program'], ['clean', 'Program without drawing'], ['preview', 'Preview'], ['multiview', 'Multiview'], ...show.sources.map(x => ['source:' + x.id, x.name]), ...beamInputs(beam)];
  const route = (output, label) => {
    const ref = show.routes[output]; // a phone that left, or Beam turned off, still has to be named
    const options = routes.some(o => o[0] === ref) ? routes : [...routes, [ref, ref === 'beam' ? 'Beam screen (Beam is off)' : 'Phone (not connected)']];
    return <Pick t={t} label={label} value={ref} onChange={next => window.show.act({ t: 'route', output, ref: next })} options={options} />;
  };
  return (
    <>
      <Pick t={t} label="Screen" value={out.display} onChange={v => setOutput('display', v)}
        options={[['', 'Off'], ['window', 'Window'], ...out.displays.map(d => [d.id, d.label]), ...(out.missing ? [[out.display, 'Screen not connected']] : [])]} />
      {out.missing ? <Note t={t}>The chosen screen is not connected. It comes back when the screen does.</Note> : null}
      {route('display', 'Screen shows')}
      <Input t={t} label={`NDI “${outputName} Program”`} type="checkbox" checked={out.ndi} onChange={e => setOutput('ndi', e.target.checked)} />
      {route('ndi', 'NDI shows')}
      <Pick t={t} label="Output size" value={out.ndiSize} onChange={v => setOutput('ndiSize', v)} options={[['720', '1280×720'], ['1080', '1920×1080'], ['4k', '3840×2160']]} />
      {out.ndi ? <Note t={t}>{out.ndiStatus ? `Sending, ${out.ndiStatus.clients} connection${out.ndiStatus.clients === 1 ? '' : 's'}` : 'Starting…'}</Note> : null}
      {mac ? <Input t={t} label="Syphon" type="checkbox" checked={out.syphon} onChange={e => setOutput('syphon', e.target.checked)} /> : null}
      {mac ? route('syphon', 'Syphon shows') : null}
      <Pick t={t} label="Video sound plays on" value={sound} onChange={v => window.show.run({ sound: v })}
        options={[['', 'This computer’s default'], ...speakers, ...(sound && !speakers.some(x => x[0] === sound) ? [[sound, 'Not connected']] : [])]} />
      <Note t={t}>{mac ? 'NDI and Syphon carry pictures only, no sound.' : 'NDI carries pictures only, no sound. Syphon works on a Mac only.'}</Note>
      <View style={s.row}><Button label="Test pattern" onPress={() => window.show.panic('test')} t={t} /></View>
      {out.errors.map(e => <Note key={e} t={t}>{e}</Note>)}
    </>
  );
}

function Remote({ c, engine, t }) {
  const set = engine.set;
  const toggle = (key, order, id, on) => set(key, order.filter(x => x === id ? on : c[key].includes(x)));
  const pens = PENS.map((_, i) => i), tools = WEB_TOOLS.map(x => x[0]);
  return (
    <>
      <Input t={t} label="Allow remote view and draw" type="checkbox" checked={c.remoteOn} onChange={e => set('remoteOn', e.target.checked)} />
      {!c.remoteOn ? null : (
        <>
          <Note t={t}>{c.remoteStatus || `${c.viewers} viewer${c.viewers === 1 ? '' : 's'}`}</Note>
          <Input t={t} label="Port" type="number" key={'port' + c.remotePort} defaultValue={c.remotePort} onBlur={e => set('remotePort', +e.target.value)} />
          <Input t={t} label="PIN" inputMode="numeric" maxLength={8} placeholder={c.pinSet ? 'Set. Type to change' : ''} key={'pin' + c.remotePin} defaultValue={c.remotePin} onBlur={e => { if (e.target.value !== c.remotePin) set('remotePin', e.target.value); }} />
          <Note t={t}>{c.remotePin ? 'Note the PIN now. It is hidden after the app restarts.' : 'The PIN is stored encrypted and cannot be shown. Set a new one if it is forgotten.'}</Note>
          <View style={s.row}><Button label="New PIN" onPress={engine.newPin} t={t} /></View>
          <Pick t={t} label="Notes side" value={c.notesSide} onChange={v => set('notesSide', v)} options={[['right', 'Right'], ['left', 'Left'], ['top', 'Top'], ['bottom', 'Bottom']]} />
          {c.qr ? <Image source={{ uri: c.qr }} accessibilityLabel="Join QR code" style={{ width: 180, height: 180 }} /> : null}
          {c.urls.map(u => <Text key={u} selectable style={[s.text, { color: t.textPrimary }]}>{u}</Text>)}
          <Note t={t}>On the same Wi‑Fi, open an address above in a browser and enter the PIN.</Note>
          {c.remoteSecure || !c.urls.length ? null : <Text accessibilityRole="alert" style={[s.text, { color: t.statusError }]}>Not encrypted: others on this Wi‑Fi can read the PIN. Upload your certificate under Beam.</Text>}
          <Note t={t}>Pens on the web page</Note>
          {PENS.map((p, i) => <Input key={p.name} t={t} label={p.name} type="checkbox" checked={c.webPens.includes(i)} onChange={e => toggle('webPens', pens, i, e.target.checked)} />)}
          <Note t={t}>Tools on the web page</Note>
          {WEB_TOOLS.map(([id, label]) => <Input key={id} t={t} label={label} type="checkbox" checked={c.webTools.includes(id)} onChange={e => toggle('webTools', tools, id, e.target.checked)} />)}
        </>
      )}
    </>
  );
}

function Controls({ c, engine, t }) {
  return (
    <>
      <Head t={t}>MIDI</Head>
      <Note t={t}>{c.midiStatus}</Note>
      <Pick t={t} label="Input" value={c.midiIn} onChange={v => engine.set('midiIn', v)} options={[['all', 'All inputs'], ...c.midiInputs.map(i => [i.id, i.name])]} />
      {ACTIONS.map(([id, label]) => (
        <View key={id} style={s.line}>
          <Text style={[s.text, s.grow, { color: t.textPrimary }]}>{label}{'\n'}<Text style={{ color: t.textSecondary }}>{noteName(c.midiMap[id])}</Text></Text>
          <Button label={c.learning === id ? '…' : 'Learn'} on={c.learning === id} onPress={() => engine.set('learning', c.learning === id ? null : id)} t={t} />
          <Button label="✕" name={`Unassign ${label}`} onPress={() => engine.set('midiMap', { ...c.midiMap, [id]: null })} t={t} />
        </View>
      ))}
      <Note t={t}>Press Learn, then play a note. Last note: {c.lastNote == null ? 'none' : noteName(c.lastNote)}</Note>
      <Note t={t}>Keys: C clear, Z undo, H hide, E eraser, P next pen, 1–9 scenes to Preview, Enter cut, Space fade, Page Down go, Page Up back, B black, L spotlight, Shift 1–9 pens, F full screen. Triple‑tap clears.</Note>
    </>
  );
}

export const TABS = { Cues, Pens, Outputs, Beam, Remote, Show, Controls };
