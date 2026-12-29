// Running a service: the cue list, and the saved shows.
import { useEffect, useState } from 'react';
import { Text, View } from 'react-native';
import { isBeam, sourcesIn } from '../switcher';
import { Pick, Input, Head, Note } from './panels';
import { Button, s } from '../kit';

const RED = '#ef4444';
const missing = (show, cue) => !isBeam(cue.ref) && !(cue.ref.startsWith('source:') ? sourcesIn(cue.ref, show.scenes).some(id => show.sources.some(x => x.id === id)) : show.scenes.some(x => x.id === cue.ref));

export function CueList({ show, live, t }) {
  const [editing, setEditing] = useState('');
  const act = window.show.act;
  const at = show.cues.findIndex(c => c.id === show.cue);
  const next = show.cues.slice(at + 1).find(c => !missing(show, c));
  return (
    <>
      <Head t={t}>Cues</Head>
      <View style={s.line}>
        <Button label="Back" onPress={() => act({ t: 'back' })} t={t} />
        <View style={s.grow}><Button label={next ? `Go: ${next.name}` : 'Go'} name="Go" on={!!next} onPress={() => act({ t: 'go' })} t={t} /></View>
      </View>
      {!show.cues.length ? <Note t={t}>{live ? 'This show has no cues yet. Press Build to add some.' : 'Put a scene on Preview, then add it as a cue.'}</Note> : null}
      {show.cues.map((c, i) => (
        <View key={c.id} style={s.stack}>
          <View style={s.line}>
            <View style={s.grow}>
              <Button label={`${i + 1}  ${c.name}${missing(show, c) ? ' (missing)' : ''}`} name={`Cue ${i + 1}: ${c.name}${show.cue === c.id ? ', on air' : ''}`}
                on={show.cue === c.id} swatch={show.cue === c.id ? RED : next?.id === c.id ? '#22c55e' : null} onPress={() => act({ t: 'jump', id: c.id })} t={t} />
            </View>
            {live ? null : <Button label="Edit" name={`Edit cue ${i + 1}`} on={editing === c.id} onPress={() => setEditing(editing === c.id ? '' : c.id)} t={t} />}
          </View>
          {!live && editing === c.id ? (
            <>
              <Input t={t} label="Name" key={c.id + c.name} defaultValue={c.name} onBlur={e => act({ t: 'cue', cue: { id: c.id, name: e.target.value } })} />
              <Pick t={t} label="Change with" value={c.take === 'fade' ? c.ms : 'cut'} onChange={v => act({ t: 'cue', cue: { id: c.id, take: v === 'cut' ? 'cut' : 'fade', ms: v === 'cut' ? c.ms : +v } })}
                options={[['cut', 'Cut'], [250, '¼ s fade'], [500, '½ s fade'], [1000, '1 s fade'], [2000, '2 s fade']]} />
              <View style={s.row}>
                <Button label="Up" name={`Move cue ${i + 1} up`} onPress={() => act({ t: 'moveCue', id: c.id, by: -1 })} t={t} />
                <Button label="Down" name={`Move cue ${i + 1} down`} onPress={() => act({ t: 'moveCue', id: c.id, by: 1 })} t={t} />
                <Button label="Remove" name={`Remove cue ${i + 1}`} onPress={() => act({ t: 'removeCue', id: c.id })} t={t} />
              </View>
            </>
          ) : null}
        </View>
      ))}
      {live ? null : <View style={s.row}><Button label="Add cue from Preview" onPress={() => act({ t: 'addCue' })} t={t} /></View>}
    </>
  );
}

export function Cues({ show, t }) { return <CueList show={show} t={t} />; }

export function Show({ show, out, t }) {
  const [list, setList] = useState({ current: '', shows: [] });
  const [name, setName] = useState(show.name);
  const [error, setError] = useState('');
  useEffect(() => { window.show.shows().then(setList); }, []);
  useEffect(() => setName(show.name), [show.name]);
  const run = (action, replaces) => {
    // opening another show changes what is on the outputs at once
    if (replaces && (out.display || out.ndi || out.syphon) && !window.confirm('An output is on. Change the show on it now?')) return;
    action().then(next => { setList(next); setError(''); }, e => setError(e.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '')));
  };
  return (
    <>
      <Head t={t}>This show</Head>
      <Input t={t} label="Name" value={name} onChange={e => setName(e.target.value)} />
      <View style={s.row}>
        <Button label="Save" onPress={() => run(() => window.show.showSave(name))} t={t} />
        <Button label="New show" onPress={() => run(window.show.showNew, true)} t={t} />
      </View>
      <Note t={t}>Change the name before Save to make a copy. Pictures and videos stay on this computer.</Note>
      <Pick t={t} label="Open a saved show" value="" onChange={id => id && run(() => window.show.showOpen(id), true)}
        options={[['', list.shows.length ? 'Choose…' : 'None saved yet'], ...list.shows.map(x => [x.id, x.id === list.current ? `${x.name} (open)` : x.name])]} />
      {error ? <Text accessibilityRole="alert" style={[s.text, { color: t.statusError }]}>{error}</Text> : null}
    </>
  );
}
