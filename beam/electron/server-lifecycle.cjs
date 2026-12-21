// Restart the local server after the dashboard saves new domain settings.
// The caller supplies the server state and actions, so this can be tested
// without Electron.

async function restartServer({
  hasServer,
  stopServer,
  serverIsUp,
  ensureServer,
  reload,
  wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  timeout = 3000,
}) {
  if (!hasServer) return { ok: false, external: true };
  await stopServer();
  const end = Date.now() + timeout;
  while (Date.now() < end && await serverIsUp()) {
    await wait(100);
  }
  if (await serverIsUp()) return { ok: false, error: 'The old server did not stop.' };
  const ok = await ensureServer();
  if (!ok) return { ok: false, error: 'The server did not start.' };
  reload();
  return { ok: true };
}

module.exports = { restartServer };
