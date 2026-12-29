// The switcher's controls: the scene bar, and the lists of scenes and sources.
import { useEffect, useState } from 'react';
import { ScrollView, Text, View } from 'react-native';
import { LAYOUTS } from '../switcher';
import { Pick, Input, Head, Note, beamInputs } from './panels';
import { Button, s } from '../kit';

const TALLY = { program: '#ef4444', preview: '#22c55e' };
const LAYOUT_NAMES = { full: 'One source', pip: 'Picture in picture', side: 'Side by side', lower: 'Lower third picture' };
const TYPE_NAMES = { camera: 'Camera', ndi: 'NDI', screen: 'Screen or window', image: 'Picture', video: 'Video', text: 'Text', timer: 'Clock or countdown', color: 'Color' };

function TextFields({ source, change, t }) {
  return source.type === 'text' ? (
    <>
      <label style={{ display: 'flex', flexDirection: 'column', gap: 4, font: '13px system-ui, sans-serif', color: t.textSecondary }}>
        Words
        <textarea rows={3} maxLength={300} key={source.text} defaultValue={source.text} onBlur={e => change({ text: e.target.value })}
          style={{ font: '13px system-ui, sans-serif', color: t.textPrimary, background: t.surface, border: `1px solid ${t.border}`, borderRadius: 8, padding: 6 }} />
      </label>
      <Pick t={t} label="Letter size" value={source.size} onChange={v => change({ size: v })} options={[['small', 'Small'], ['medium', 'Medium'], ['large', 'Large']]} />
    </>
  ) : (
    <>
      <Pick t={t} label="Shows" value={source.mode} onChange={v => change({ mode: v })} options={[['clock', 'Time of day'], ['countdown', 'Countdown from when it goes on air'], ['until', 'Countdown to a time']]} />
      {source.mode === 'countdown' ? <Input t={t} label="Minutes" type="number" min="0.1" step="0.5" key={source.seconds} defaultValue={source.seconds / 60}
        onBlur={e => { const n = Math.round(+e.target.value * 60); if (n !== source.seconds) change({ seconds: n }); }} /> : null}
      {source.mode === 'until' ? <Input t={t} label="Time" type="time" value={source.at} onChange={e => change({ at: e.target.value })} /> : null}
    </>
  );
}

export function SceneBar({ show, t }) {
  // one line that scrolls, so many scenes never squeeze the Program picture
  return (
    <ScrollView horizontal style={{ flexGrow: 0 }} contentContainerStyle={s.line}>
      {show.scenes.map((x, i) => (
        <Button key={x.id} label={`${i + 1}  ${x.name}`} on={show.preview === x.id} t={t}
          name={`${x.name}${show.program === x.id ? ', on Program' : ''}`}
          swatch={show.program === x.id ? TALLY.program : show.preview === x.id ? TALLY.preview : null}
          onPress={() => window.show.act({ t: 'preview', ref: x.id })} />
      ))}
      <Button label="+ Scene" onPress={() => window.show.act({ t: 'addScene' })} t={t} />
    </ScrollView>
  );
}

function SceneEditor({ show, beam, t }) {
  const scene = show.scenes.find(x => x.id === show.preview);
  if (!scene) return <Note t={t}>Preview is showing one source.</Note>;
  const change = patch => window.show.act({ t: 'scene', scene: { id: scene.id, ...patch } });
  const sources = [['', 'Nothing'], ...show.sources.map(x => [x.id, x.name]), ...beamInputs(beam)];
  for (const id of [scene.a, scene.b]) if (id && !sources.some(o => o[0] === id)) sources.push([id, id === 'beam' ? 'Beam screen' : 'Phone (not connected)']);
  return (
    <>
      <Input t={t} label="Name" key={scene.id + scene.name} defaultValue={scene.name} onBlur={e => change({ name: e.target.value })} />
      <Pick t={t} label="Layout" value={scene.layout} onChange={v => change({ layout: v })} options={LAYOUTS.map(l => [l, LAYOUT_NAMES[l]])} />
      <Pick t={t} label={scene.layout === 'full' ? 'Source' : 'First source'} value={scene.a} onChange={v => change({ a: v })} options={sources} />
      {scene.layout === 'full' ? null : <Pick t={t} label="Second source" value={scene.b} onChange={v => change({ b: v })} options={sources} />}
      {show.scenes.length > 1 ? <View style={s.row}><Button label="Delete scene" onPress={() => window.show.act({ t: 'removeScene', id: scene.id })} t={t} /></View> : null}
    </>
  );
}

function useCameras() {
  const [list, setList] = useState([]);
  useEffect(() => {
    let gone = false;
    const find = async () => (await navigator.mediaDevices.enumerateDevices()).filter(d => d.kind === 'videoinput');
    const look = async () => {
      let found = await find();
      if (!found.some(c => c.label)) { // a throwaway request fills in the names
        try { (await navigator.mediaDevices.getUserMedia({ video: true })).getTracks().forEach(x => x.stop()); found = await find(); } catch { /* no camera access */ }
      }
      if (!gone) setList(found.map(c => [c.deviceId, c.label || 'Camera']));
    };
    look();
    navigator.mediaDevices.addEventListener('devicechange', look);
    return () => { gone = true; navigator.mediaDevices.removeEventListener('devicechange', look); };
  }, []);
  return list;
}

function SourceRow({ source, state, choices, t }) {
  const [open, setOpen] = useState(false);
  const change = patch => window.show.act({ t: 'source', source: { id: source.id, ...patch } });
  const key = { camera: 'device', ndi: 'ndi', screen: 'screen' }[source.type];
  const options = key && [['', 'Choose…'], ...choices];
  if (key && source[key] && !options.some(o => o[0] === source[key])) options.push([source[key], source.type === 'ndi' ? source[key] : 'Not connected']);
  return (
    <View style={s.stack}>
      <View style={s.line}>
        <Text style={[s.text, s.grow, { color: t.textPrimary }]}>{source.name}{'\n'}<Text style={{ color: t.textSecondary }}>{TYPE_NAMES[source.type]}{state && state !== 'live' ? ` · ${state === 'lost' ? 'signal lost' : state === 'starting' ? 'starting' : 'not available'}` : ''}</Text></Text>
        <Button label="Edit" name={`Edit ${source.name}`} on={open} onPress={() => setOpen(!open)} t={t} />
      </View>
      {open ? (
        <>
          <Input t={t} label="Name" key={source.name} defaultValue={source.name} onBlur={e => change({ name: e.target.value })} />
          {key ? <Pick t={t} label="Input" value={source[key]} onChange={v => change({ [key]: v })} options={options} /> : null}
          {source.type === 'text' || source.type === 'timer' ? (
            <>
              <TextFields source={source} change={change} t={t} />
              <Input t={t} label="Letter color" type="color" value={source.color} onChange={e => change({ color: e.target.value })} />
              <Input t={t} label="Background" type="checkbox" checked={!!source.bg} onChange={e => change({ bg: e.target.checked ? '#000000' : '' })} />
              {source.bg ? <Input t={t} label="Background color" type="color" value={source.bg} onChange={e => change({ bg: e.target.value })} /> : null}
            </>
          ) : null}
          {source.type === 'video' ? (
            <>
              <Input t={t} label="Loop" type="checkbox" checked={source.loop} onChange={e => change({ loop: e.target.checked })} />
              <Input t={t} label="Play sound" type="checkbox" checked={source.sound} onChange={e => change({ sound: e.target.checked })} />
            </>
          ) : null}
          {source.type === 'text' || source.type === 'timer' ? null : source.type === 'color' ? <Input t={t} label="Color" type="color" value={source.color} onChange={e => change({ color: e.target.value })} /> : (
            <Pick t={t} label="Fit" value={source.fit} onChange={v => change({ fit: v })}
              options={[['contain', 'Fit (letterbox)'], ['cover', 'Fill (crop centered)'], ['crop', 'Crop (choose side)'], ['fill', 'Stretch']]} />
          )}
          {source.fit === 'crop' ? <Pick t={t} label="Keep" value={source.crop} onChange={v => change({ crop: v })}
            options={[['left', 'Left'], ['right', 'Right'], ['top', 'Top'], ['bottom', 'Bottom'], ['center', 'Center']]} /> : null}
          <View style={s.row}>
            <Button label="Preview alone" onPress={() => window.show.act({ t: 'preview', ref: 'source:' + source.id })} t={t} />
            <Button label="Remove" name={`Remove ${source.name}`} onPress={() => window.show.act({ t: 'removeSource', id: source.id })} t={t} />
          </View>
        </>
      ) : null}
    </View>
  );
}

export function Library({ show, out, beam, t }) {
  const cameras = useCameras();
  const [screens, setScreens] = useState([]);
  const ndi = (out?.ndiSources || []).map(n => [n, n]);
  const choices = { camera: cameras, ndi, screen: screens };
  const add = source => window.show.act({ t: 'addSource', source });
  // the list of screens is read only when someone works with screen capture
  const listScreens = () => window.show.screens().then(list => setScreens(list.map(x => [x.id, x.name])));
  return (
    <>
      <Head t={t}>Scene in Preview</Head>
      <SceneEditor show={show} beam={beam} t={t} />
      <Head t={t}>Sources</Head>
      {show.sources.map(x => <SourceRow key={x.id} source={x} state={out?.sources?.[x.id]} choices={choices[x.type] || []} t={t} />)}
      <Pick t={t} label="Add a source" value="" onChange={v => {
        if (v === 'image') return window.show.addImage();
        if (v === 'video') return window.show.addVideo();
        if (v === 'screen') listScreens();
        if (v.startsWith('camera:')) add({ type: 'camera', device: v.slice(7), name: cameras.find(c => c[0] === v.slice(7))?.[1] });
        else if (v.startsWith('ndi:')) add({ type: 'ndi', ndi: v.slice(4), name: v.slice(4) });
        else if (v === 'text') add({ type: 'text', name: 'Text', text: 'Welcome' });
        else if (v) add({ type: v, name: TYPE_NAMES[v] });
      }} options={[['', 'Choose…'], ...cameras.map(c => ['camera:' + c[0], 'Camera: ' + c[1]]), ...ndi.map(n => ['ndi:' + n[0], 'NDI: ' + n[0]]), ['screen', 'Screen or window'], ['image', 'Picture…'], ['video', 'Video…'], ['text', 'Text'], ['timer', 'Clock or countdown'], ['color', 'Color']]} />
      {show.sources.some(x => x.type === 'screen') && !screens.length ? <View style={s.row}><Button label="List screens" onPress={listScreens} t={t} /></View> : null}
    </>
  );
}
