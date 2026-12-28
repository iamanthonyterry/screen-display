// NDI runs inside the compositor's own process so frames are not copied between processes.
// This window only ever loads local files.
const { ipcRenderer } = require('electron');
const { pathToFileURL } = require('url');

const grandi = import(pathToFileURL(require.resolve('grandi')).href).then(m => m.default);

window.spike = {
  config: () => ipcRenderer.invoke('config'),
  report: r => ipcRenderer.send('report', r),
  finished: r => ipcRenderer.send('finished', r),
  async sources() {
    const g = await grandi;
    this.finder ||= await g.find({ showLocalSources: true });
    await this.finder.wait(500);
    return this.finder.sources();
  },
  async receive(source, onFrame, alive) {
    const g = await grandi;
    const r = await g.receive({ source, colorFormat: g.ColorFormat.UYVY_BGRA });
    while (alive()) {
      const f = await r.data(1000);
      if (f.type === 'video') onFrame(f, f.fourCC === g.FourCC.UYVY || f.fourCC === g.FourCC.UYVA);
    }
    const dropped = r.performance().dropped.videoFrames;
    r.destroy();
    return dropped;
  },
  async sender(name, width, height) {
    const g = await grandi;
    const s = await g.send({ name, clockVideo: false });
    return data => s.video({
      xres: width, yres: height, frameRateN: 30, frameRateD: 1, pictureAspectRatio: width / height,
      fourCC: g.FourCC.UYVY, frameFormatType: g.FrameType.Progressive, lineStrideBytes: width * 2,
      data: Buffer.from(data.buffer),
    });
  },
};
