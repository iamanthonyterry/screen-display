// One scan, then a short guided setup.
// If this phone already trusts the certificate, go straight to the show.

const sub = document.getElementById('sub');
const steps = document.getElementById('steps');
const go = document.getElementById('go');
const recheck = document.getElementById('recheck');
const secureStatus = document.getElementById('secure-status');

// Show the steps for this phone only. An iPad reports a Mac user agent, so it
// needs the touch check as well.
const ua = navigator.userAgent;
const isIOS = /iPhone|iPad|iPod/i.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
const isAndroid = /Android/i.test(ua);

if (isIOS) document.getElementById('ios-steps').hidden = false;
else if (isAndroid) document.getElementById('android-steps').hidden = false;
else document.getElementById('other-steps').hidden = false;

let showUrl = '';

async function loadInfo() {
  try {
    const info = await (await fetch('/api/info', { cache: 'no-store' })).json();
    const host = info.publicDomain || location.hostname;
    showUrl = `https://${host}:${info.httpsPort}/join`;
  } catch {
    showUrl = `https://${location.hostname}:8443/join`;
  }
}

function setStatus(text, kind = '') {
  secureStatus.textContent = text;
  secureStatus.className = 'status' + (kind ? ' ' + kind : '');
}

// A request to the https address fails when the phone does not trust the
// certificate yet. That is the test.
async function trusted() {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 2500);
  try {
    await fetch(showUrl.replace('/join', '/api/info'), {
      mode: 'no-cors',
      cache: 'no-store',
      signal: ctrl.signal,
    });
    return true;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

// The setup page itself comes from the laptop over plain http. If even that
// fails, the phone has left the Wi-Fi or the laptop has stopped.
async function laptopReachable() {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 2500);
  try {
    const res = await fetch('/api/info', { cache: 'no-store', signal: ctrl.signal });
    return res.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

function opening() {
  sub.textContent = 'Opening the show...';
  setStatus('The secure page opens. Opening the show...', 'ok');
}

// Say why the show page does not open yet, so the next step is clear.
async function showReason() {
  steps.hidden = false;
  if (await laptopReachable()) {
    sub.textContent = 'Three quick steps, then the show.';
    setStatus('Not trusted yet. Finish step 2, then tap Check again.', 'warn');
  } else {
    sub.textContent = 'Cannot reach the laptop.';
    setStatus(
      'This phone cannot reach the laptop. Check that it is on the same Wi-Fi as the laptop, then tap Check again.',
      'bad',
    );
  }
}

async function check() {
  if (!showUrl) await loadInfo();
  if (await trusted()) {
    opening();
    location.replace(showUrl);
    return;
  }

  // One more try, in case the first request was slow. Only then show the steps.
  await new Promise((r) => setTimeout(r, 1200));
  if (await trusted()) {
    opening();
    location.replace(showUrl);
    return;
  }

  await showReason();
}

let tries = 0;

go.onclick = async () => {
  if (!showUrl) await loadInfo();
  if (await trusted()) {
    opening();
    location.replace(showUrl);
    return;
  }
  tries += 1;
  // Never leave someone stuck: on the second tap, go anyway and let the
  // browser show its own warning if the certificate is still not trusted.
  if (tries >= 2) {
    location.replace(showUrl);
    return;
  }
  setStatus('Not trusted yet. Finish step 2, then tap Check again. Tap Open again to try anyway.', 'warn');
};

recheck.onclick = async () => {
  if (!showUrl) await loadInfo();
  setStatus('Checking the secure page...');
  if (await trusted()) {
    opening();
    location.replace(showUrl);
    return;
  }
  await showReason();
};

document.querySelector('a[href="/ca.crt"]').addEventListener('click', () => {
  setStatus('After you install it, turn it on in Settings, then come back here. This page checks by itself.', 'warn');
});

// Coming back from Settings is the moment the phone may have become trusted.
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') check();
});

check();
