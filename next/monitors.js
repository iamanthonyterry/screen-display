// The mixer's Preview, Program and multiview pictures in this page, over a local connection.
export function watchMonitors(bridge, onStream) {
  let pc = null, names = new Map(), queue = Promise.resolve();
  bridge.onSignal(m => {
    queue = queue.then(async () => {
      if (m.offer) {
        pc?.close();
        pc = new RTCPeerConnection({ iceServers: [] });
        names = new Map(m.tracks);
        pc.ontrack = e => { e.receiver.playoutDelayHint = 0; onStream(names.get(e.transceiver.mid), new MediaStream([e.track])); };
        pc.onicecandidate = e => e.candidate && bridge.signal({ ice: e.candidate.toJSON() });
        await pc.setRemoteDescription(m.offer);
        await pc.setLocalDescription(await pc.createAnswer());
        bridge.signal({ answer: pc.localDescription.toJSON() });
      } else if (m.ice && pc) await pc.addIceCandidate(m.ice);
    }).catch(() => {});
  });
  // the mixer is usually ready before this page, so ask for a fresh offer
  bridge.signal({ restart: true });
  bridge.onOutputsReady(() => bridge.signal({ restart: true }));
  return () => pc?.close();
}
