// A solid green NDI source, standing in for another computer. Usage: node ndi-send.js <name>
(async () => {
  const g = (await import('grandi')).default;
  const sender = await g.send({ name: process.argv[2], clockVideo: true });
  const data = Buffer.alloc(640 * 360 * 4);
  for (let i = 0; i < data.length; i += 4) { data[i + 1] = 255; data[i + 3] = 255; }
  for (;;) await sender.video({ xres: 640, yres: 360, frameRateN: 30, frameRateD: 1, pictureAspectRatio: 16 / 9, fourCC: g.FourCC.BGRA, frameFormatType: g.FrameType.Progressive, lineStrideBytes: 640 * 4, data });
})();
