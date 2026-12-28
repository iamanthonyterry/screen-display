// The phones' camera links. The mixer answers each phone's offer, so their pictures arrive here.
function createPhones({ send }) {
  const phones = new Map(); // id -> { meta, pc, video, askedAt, tries, createdAt }
  let videoOn = false;

  const get = id => {
    let p = phones.get(id);
    if (!p) {
      const video = document.createElement('video');
      video.muted = true;
      phones.set(id, p = { meta: { id }, pc: null, video, askedAt: 0, tries: 0, createdAt: 0 });
    }
    return p;
  };
  const drop = p => { p.pc?.close(); p.pc = null; p.video.srcObject = null; };
  const connected = p => p.pc?.connectionState === 'connected';
  const picture = id => {
    const p = phones.get(id);
    return p && connected(p) && p.video.readyState >= 2 ? { image: p.video, w: p.video.videoWidth, h: p.video.videoHeight } : null;
  };

  async function offer({ id, sdp, offerId }) {
    const p = get(id);
    drop(p);
    const pc = p.pc = new RTCPeerConnection({ iceServers: [] });
    p.createdAt = Date.now();
    pc.ontrack = e => { p.tries = 0; p.video.srcObject = e.streams[0] || new MediaStream([e.track]); p.video.play().catch(() => {}); };
    try {
      await pc.setRemoteDescription(sdp);
      await pc.setLocalDescription(await pc.createAnswer());
      // one message carries the whole answer, so the addresses must be in it
      await new Promise(done => {
        if (pc.iceGatheringState === 'complete') return done();
        pc.addEventListener('icegatheringstatechange', () => pc.iceGatheringState === 'complete' && done());
        setTimeout(done, 4000);
      });
      if (p.pc === pc) send({ answer: { id, sdp: pc.localDescription.toJSON(), offerId } });
    } catch (e) { console.error('phone video', e.message); }
  }

  // Ask a phone again when its link never came up: twice, then once a minute.
  function ask() {
    const now = Date.now();
    for (const p of phones.values()) {
      if (p.pc && !connected(p) && now - p.createdAt > 8000) drop(p);
      if (!videoOn || !p.meta.online || p.pc || now - p.askedAt < 8000) continue;
      if (p.tries >= 2) { if (now - p.askedAt < 60000) continue; p.tries = 0; }
      p.tries += 1; p.askedAt = now;
      send({ reoffer: p.meta.id });
    }
  }
  const timer = setInterval(ask, 2000);

  return {
    offer, picture,
    set(list, on) {
      if (on !== videoOn) { videoOn = on; for (const p of phones.values()) { p.tries = 0; p.askedAt = 0; if (!on) drop(p); } }
      const seen = new Set(list.map(m => m.id));
      for (const [id, p] of phones) if (!seen.has(id)) { drop(p); phones.delete(id); }
      for (const meta of list) get(meta.id).meta = meta;
      ask();
    },
    // Phones with a picture, in a steady order: the order of the contact sheet.
    live: () => [...phones.values()].filter(p => picture(p.meta.id)).sort((a, b) => (a.meta.index || 0) - (b.meta.index || 0))
      .slice(0, 48).map(p => p.meta),
    states: () => Object.fromEntries([...phones].map(([id, p]) => [id, { live: !!picture(id), w: p.video.videoWidth, h: p.video.videoHeight }])),
    closeAll() { clearInterval(timer); for (const p of phones.values()) drop(p); phones.clear(); },
  };
}

module.exports = { createPhones };
