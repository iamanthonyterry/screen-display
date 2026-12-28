// Receives an output as another computer would, and reports what really arrived. Runs as its own process.
const { decode, summarize, SPAN } = require('./stamp');
(async () => {
  const g = (await import('grandi')).default;
  const [name, seconds] = [process.argv[2], Number(process.argv[3])];
  const finder = await g.find({ showLocalSources: true });
  let source;
  while (!source) { await finder.wait(1000); source = finder.sources().find(s => s.name.includes(`(${name})`)); }
  const receiver = await g.receive({ source, colorFormat: g.ColorFormat.UYVY_BGRA });
  const frames = [];
  let unreadable = 0, end = 0;
  while (!end || performance.now() < end) {
    const f = await receiver.data(1000);
    if (f.type !== 'video') continue;
    end ||= performance.now() + seconds * 1000;
    const now = Date.now() % SPAN;
    const uyvy = f.fourCC === g.FourCC.UYVY || f.fourCC === g.FourCC.UYVA;
    const luma = uyvy ? (x, y) => f.data[y * f.lineStrideBytes + x * 2 + 1] : (x, y) => f.data[y * f.lineStrideBytes + x * 4 + 1];
    const stamp = decode(luma, f.xres);
    if (stamp) frames.push({ seq: stamp.seq, latency: now - stamp.ms });
    else unreadable++;
  }
  console.log(JSON.stringify({ name, unreadable, sdkDropped: receiver.performance().dropped.videoFrames, ...summarize(frames) }));
  process.exit(0);
})();
