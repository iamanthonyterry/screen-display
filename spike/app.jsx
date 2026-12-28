import { useEffect, useRef, useState } from 'react';
import { AppRegistry, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { createEngine } from './engine';

function Button({ label, on, onPress }) {
  return (
    <Pressable accessibilityRole="button" accessibilityState={{ selected: !!on }} onPress={onPress} style={[s.button, on && s.on]}>
      <Text style={s.text}>{label}</Text>
    </Pressable>
  );
}

function App() {
  const [engine, setEngine] = useState(null);
  const [error, setError] = useState('');
  const [sources, setSources] = useState([]);
  const [, redraw] = useState(0);
  const stage = useRef(null);

  useEffect(() => {
    let timers = [];
    (async () => {
      const config = await window.spike.config();
      const e = await createEngine(config);
      stage.current.appendChild(e.canvas);
      setEngine(e);
      let looking = false;
      const look = async () => {
        if (looking) return;
        looking = true;
        const list = await window.spike.sources();
        looking = false;
        setSources(list);
        if (config.measure && e.stats.ndi === 'none') {
          const test = list.find(x => x.name.includes('(SD Spike Source)'));
          if (test) e.useSource(test);
        }
      };
      timers.push(setInterval(look, 2000), setInterval(() => redraw(n => n + 1), 100));
      if (config.measure) {
        e.openDisplay();
        let t = 0;
        timers.push(
          setInterval(() => config.staticInk || e.scribble((t += 0.05)), 33),
          setInterval(() => e.fadeTo(e.target ? 0 : 1, 1000), 5000),
          setInterval(() => window.spike.report({ ...e.stats }), 5000),
        );
        setTimeout(() => window.spike.finished({ ...e.stats, ms: e.timings() }), config.minutes * 60000);
      }
    })().catch(e => setError(e.stack));
    return () => timers.forEach(clearInterval);
  }, []);

  return (
    <View style={s.root}>
      <View style={s.side}>
        <Text style={s.title}>NDI sources</Text>
        <ScrollView>
          {sources.map(x => <Button key={x.name} label={x.name} on={engine?.stats.ndi === x.name} onPress={() => engine.useSource(x)} />)}
        </ScrollView>
      </View>
      <View style={s.main}>
        <View ref={stage} />
        <View style={s.row}>
          <Button label="Camera" on={engine && !engine.target} onPress={() => engine?.fadeTo(0, 1000)} />
          <Button label="NDI" on={engine?.target === 1} onPress={() => engine?.fadeTo(1, 1000)} />
          <Button label="Cut" onPress={() => engine?.fadeTo(engine.target ? 0 : 1, 1)} />
          <Button label="Clear drawing" onPress={() => engine?.clearInk()} />
          <Button label="Display window" onPress={() => engine?.openDisplay()} />
        </View>
        <Text style={s.stats}>{error || (engine ? Object.entries(engine.stats).map(([k, v]) => `${k}: ${typeof v === 'number' ? Math.round(v) : v}`).join('\n') : 'Starting…')}</Text>
      </View>
    </View>
  );
}

const s = StyleSheet.create({
  root: { flex: 1, flexDirection: 'row', backgroundColor: '#141414' },
  side: { width: 240, padding: 10, gap: 10 },
  main: { flex: 1, padding: 10, gap: 10 },
  row: { flexDirection: 'row', flexWrap: 'wrap', gap: 10 },
  button: { paddingVertical: 10, paddingHorizontal: 14, borderRadius: 8, backgroundColor: '#202020' },
  on: { backgroundColor: '#5A5E46' },
  title: { color: '#F5F5F5', fontSize: 16, fontWeight: '600' },
  text: { color: '#F5F5F5' },
  stats: { color: '#C4C4C4', fontFamily: 'ui-monospace, Menlo, monospace', fontSize: 12 },
});

AppRegistry.registerComponent('spike', () => App);
AppRegistry.runApplication('spike', { rootTag: document.getElementById('root') });
