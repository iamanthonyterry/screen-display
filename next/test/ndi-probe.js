// Receives an NDI source as another computer would and reports what arrived.
// Usage: node ndi-probe.js <source name> <seconds>
(async () => {
  const g = (await import('grandi')).default;
  const [name, seconds] = [process.argv[2], Number(process.argv[3])];
  const finder = await g.find({ showLocalSources: true });
  let source;
  const giveUp = Date.now() + 20000;
  while (!source && Date.now() < giveUp) { await finder.wait(500); source = finder.sources().find(s => s.name.includes(`(${name})`)); }
  if (!source) { console.log(JSON.stringify({ error: 'source not found' })); process.exit(0); }
  const receiver = await g.receive({ source, colorFormat: g.ColorFormat.BGRX_BGRA });
  let frames = 0, last = null, end = 0, changes = 0, previous = '';
  while (!end || Date.now() < end) {
    const f = await receiver.data(1000);
    if (f.type !== 'video') { if (!end && Date.now() > giveUp) break; continue; }
    end ||= Date.now() + seconds * 1000;
    frames++; last = f;
    // a coarse checksum of the picture: does it keep changing (live camera)?
    let sum = 0; for (let i = 0; i < f.data.length; i += 4097) sum = (sum * 31 + f.data[i]) | 0;
    if (sum !== previous) changes++;
    previous = sum;
  }
  if (!last) { console.log(JSON.stringify({ error: 'no frames' })); process.exit(0); }
  const at = (x, y) => { const o = Math.floor(y * (last.yres - 1)) * last.lineStrideBytes + Math.floor(x * (last.xres - 1)) * 4; return [last.data[o + 2], last.data[o + 1], last.data[o], last.data[o + 3]]; };
  let red = 0;
  for (let o = 0; o < last.data.length; o += 4) if (last.data[o + 2] > 200 && last.data[o + 1] < 110 && last.data[o] < 110) red++;
  console.log(JSON.stringify({ width: last.xres, height: last.yres, frames, changes, red, left: at(0.1, 0.5), right: at(0.9, 0.5), dropped: receiver.performance().dropped.videoFrames }));
  process.exit(0);
})();
