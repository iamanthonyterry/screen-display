# Lifepoint Screen Display

A Mac and Windows app with two tools, opened from one home page:

- **Canvas:** draw over a live camera, with MIDI control and a PIN-protected web remote. Sends to a display, a window or NDI.
- **Beam:** turns phones on the same Wi-Fi into a light show, camera feeds, teams or a quiz. Sends to windows or NDI.

Beam asks for a host PIN the first time it opens. Other devices need it to control the show; phones that join do not. The app on the laptop stays unlocked.

2.0 has no Syphon output. For phones to join Beam, upload a publicly trusted certificate for your own domain (Mac and Windows).

The app's license terms, including NDI's, are in [next/EULA.txt](next/EULA.txt).

## Run it

Needs Node 20 or newer and pnpm.

```bash
pnpm install --ignore-scripts
pnpm run setup
pnpm start
```

`setup` downloads Electron. Before a build, `pnpm run ndi` downloads NDI's SDK and puts its current library in place (running it accepts NDI's license); the build scripts do this themselves.

## Test

```bash
pnpm test
```

This runs the server tests, the app tests (hidden, with a fake camera) and the Beam suite. It takes about two minutes. Run the app tests on a Mac.

## Release

1. Set the new version in `package.json` and merge to `main`.
2. Push a matching tag, such as `v1.1.0`.

GitHub Actions runs the tests, builds both apps, and publishes the release only if everything succeeds. Installed apps update from it. The Mac app is signed and notarized; the Windows app is not signed.

## Where things are

| Path | What it does |
|---|---|
| `main.js` | Windows, outputs, updates, and the Beam server process |
| `home.*` | Home page |
| `canvas.*`, `output.html` | Canvas and the picture it sends out |
| `remote-server.js`, `remote.html` | Canvas web remote (port 8787) |
| `ndi.js` | NDI output |
| `beam/server.mjs`, `beam/public/` | Beam server (ports 8080 and 8443) and its pages |
| `scripts/` | Setup, local start and packaging |

Settings are stored in the `screen-display` app data folder. Keep that name, or updates will lose them.
