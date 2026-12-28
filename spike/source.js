// Test NDI source: a moving bar with a frame stamp. Runs as its own process.
const { encode } = require('./stamp');
(async () => {
  const g = (await import('grandi')).default;
  const height = Number(process.argv[2]) || 1080, width = height * 16 / 9;
  const sender = await g.send({ name: 'SD Spike Source', clockVideo: false });
  const data = Buffer.alloc(width * height * 4, 96);
  const start = performance.now();
  for (let seq = 0; ; seq++) {
    const wait = start + seq * 1000 / 30 - performance.now();
    if (wait > 0) await new Promise(r => setTimeout(r, wait));
    const bar = (seq * 16) % (width - 80);
    for (let y = height / 2; y < height / 2 + 200; y++) {
      data.fill(96, y * width * 4, (y + 1) * width * 4);
      data.fill(230, (y * width + bar) * 4, (y * width + bar + 80) * 4);
    }
    // An orange patch, so a colour mistake in the input path shows.
    for (let y = height / 8; y < height / 4; y++) for (let x = width * 3 / 4; x < width * 7 / 8; x++) data.set([0, 128, 255, 255], (y * width + x) * 4);
    encode(data, width, seq & 0xffff, Date.now());
    if (seq && seq % 300 === 0) console.error(`source: ${(seq * 1000 / (performance.now() - start)).toFixed(1)} fps`);
    await sender.video({ xres: width, yres: height, frameRateN: 30, frameRateD: 1, pictureAspectRatio: 16 / 9, fourCC: g.FourCC.BGRA, frameFormatType: g.FrameType.Progressive, lineStrideBytes: width * 4, data });
  }
})();
