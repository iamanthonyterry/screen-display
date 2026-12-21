// Collect page errors and peer connections for the test summary.
window.__errors = [];
window.addEventListener('error', (event) => {
  window.__errors.push(String(event.message || event.error || event));
});
window.addEventListener('unhandledrejection', (event) => {
  window.__errors.push('rejection: ' + String(event.reason));
});

const NativePC = window.RTCPeerConnection;
window.__pcs = [];
window.RTCPeerConnection = function (...args) {
  const pc = new NativePC(...args);
  window.__pcs.push(pc);
  return pc;
};
window.RTCPeerConnection.prototype = NativePC.prototype;

// The phone page opened with ?blockcam=1 pretends the camera was refused.
if (location.search.includes('blockcam') && navigator.mediaDevices) {
  navigator.mediaDevices.getUserMedia = () => Promise.reject(new DOMException('Permission denied', 'NotAllowedError'));
}

// The dashboard in tests gets a fake MIDI input. The test sends clock and note
// messages into the real Web MIDI handler with window.__midi.emit(...).
if (location.pathname === '/console') {
  const input = {
    id: 'fake-midi-in',
    name: 'Fake MIDI Clock',
    manufacturer: 'Test',
    state: 'connected',
    type: 'input',
    connection: 'open',
    onmidimessage: null,
  };
  const access = {
    inputs: new Map([[input.id, input]]),
    outputs: new Map(),
    sysexEnabled: false,
    onstatechange: null,
  };
  window.__midi = {
    input,
    emit: (bytes, timeStamp) => {
      if (!input.onmidimessage) return;
      const event = { data: Uint8Array.from(bytes) };
      if (Number.isFinite(timeStamp)) event.timeStamp = timeStamp;
      input.onmidimessage(event);
    },
  };
  Object.defineProperty(navigator, 'requestMIDIAccess', {
    configurable: true,
    value: () => Promise.resolve(access),
  });
}

// The setup page opened with ?sim=nocert or ?sim=offline pretends the secure
// page does not open, so the two failure messages can be checked.
const sim = new URLSearchParams(location.search).get('sim');
if (sim === 'nocert' || sim === 'offline') {
  const realFetch = window.fetch.bind(window);
  window.fetch = (input, init) => {
    const url = typeof input === 'string' ? input : input.url;
    if (sim === 'nocert' && url.startsWith('https://')) return Promise.reject(new TypeError('Failed to fetch'));
    if (sim === 'offline' && url.includes('/api/info')) return Promise.reject(new TypeError('Failed to fetch'));
    return realFetch(input, init);
  };
}
