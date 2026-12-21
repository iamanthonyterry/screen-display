'use strict';

// macOS 15 and later gate outgoing connections to local network addresses
// behind the Local Network privilege. There is no API that reads the privilege
// (Apple TN3179). A TCP connect to the router on the discard port shows it:
// macOS blocks the connect at once with EHOSTUNREACH when access is off.
// Connected or refused means the packet went out, so access is on. A timeout
// also means it was not blocked.

const net = require('node:net');
const { execFile } = require('node:child_process');

const SETTINGS_URL = 'x-apple.systempreferences:com.apple.preference.security?Privacy_LocalNetwork';

function parseDefaultRoute(text) {
  const source = String(text || '');
  const gateway = source.match(/^\s*gateway:\s*(\S+)/m);
  const iface = source.match(/^\s*interface:\s*(\S+)/m);
  return { gateway: gateway ? gateway[1] : '', interface: iface ? iface[1] : '' };
}

function parseDefaultGateway(text) {
  return parseDefaultRoute(text).gateway;
}

// A VPN can own the default route. A probe through a tunnel does not show
// whether macOS allows Local Network access on Wi-Fi or Ethernet.
function isTunnelInterface(name) {
  return /^(utun|ipsec|ppp|tun|tap)/i.test(String(name || ''));
}

function defaultRoute(timeoutMs = 1500) {
  return new Promise((resolve) => {
    execFile('/sbin/route', ['-n', 'get', 'default'], { timeout: timeoutMs }, (err, stdout) => {
      if (err) {
        resolve({ gateway: '', interface: '' });
        return;
      }
      resolve(parseDefaultRoute(stdout));
    });
  });
}

async function defaultGateway(timeoutMs = 1500) {
  return (await defaultRoute(timeoutMs)).gateway;
}

function classifyProbeError(code) {
  if (code === 'EHOSTUNREACH' || code === 'EHOSTDOWN' || code === 'EACCES' || code === 'EPERM') return 'denied';
  if (code === 'ENETUNREACH' || code === 'ENETDOWN' || code === 'EADDRNOTAVAIL') return 'no-network';
  // Connected, refused and timed out all mean macOS let the packet leave.
  if (code === 'ECONNREFUSED' || code === 'ETIMEDOUT') return 'allowed';
  return 'unknown';
}

function probeTcp(host, port = 9, timeoutMs = 1500) {
  return new Promise((resolve) => {
    let done = false;
    const socket = net.connect({ host, port });
    const finish = (outcome) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(outcome);
    };
    const timer = setTimeout(() => finish('allowed'), timeoutMs);
    socket.once('connect', () => finish('allowed'));
    socket.once('error', (err) => finish(classifyProbeError(err && err.code)));
  });
}

async function checkLocalNetwork({ platform = process.platform, packaged = false } = {}) {
  if (platform !== 'darwin') {
    return { applicable: false, granted: true, reason: 'not-needed', detail: 'This computer does not ask for Local Network permission.' };
  }
  if (!packaged) {
    return {
      applicable: false,
      granted: true,
      reason: 'not-needed',
      detail: 'This check runs in the installed app. A copy started from Terminal is exempt from the macOS question.',
    };
  }
  const route = await defaultRoute();
  if (!route.gateway) return { applicable: true, granted: false, reason: 'no-network' };
  if (isTunnelInterface(route.interface) || !net.isIP(route.gateway)) {
    return { applicable: true, granted: false, reason: 'unknown' };
  }
  const outcome = await probeTcp(route.gateway, 9, 1500);
  if (outcome === 'allowed') return { applicable: true, granted: true, reason: 'allowed' };
  if (outcome === 'denied') return { applicable: true, granted: false, reason: 'denied' };
  if (outcome === 'no-network') return { applicable: true, granted: false, reason: 'no-network' };
  return { applicable: true, granted: false, reason: 'unknown' };
}

module.exports = {
  SETTINGS_URL,
  parseDefaultRoute,
  parseDefaultGateway,
  isTunnelInterface,
  defaultRoute,
  defaultGateway,
  classifyProbeError,
  probeTcp,
  checkLocalNetwork,
};
