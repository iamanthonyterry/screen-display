# Lifepoint Screen Display

A Mac and Windows app with two tools, opened from one home page:

- **Canvas:** draw over a live camera, with MIDI control and a PIN-protected web remote. Sends to a display, a window, NDI or Syphon.
- **Beam:** turns phones on the same Wi-Fi into a light show, camera feeds, teams or a quiz. Sends to windows, NDI or Syphon.

Beam asks for a host PIN the first time it opens. Other devices need it to control the show; phones that join do not. The app on the laptop stays unlocked.

Syphon is Mac only. On Windows, Beam needs its own public HTTPS certificate.

## Run it

Needs Node 20 or newer and pnpm.

```bash
pnpm install --ignore-scripts
pnpm run setup
pnpm start
```

`setup` downloads Electron and a pinned Syphon framework.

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
| `control-server.js`, `control-protocol.js` | Canopy control (port 8791), described in `docs/canopy-control.md` |
| `ndi.js`, `syphon.js` | Video outputs |
| `beam/server.mjs`, `beam/public/` | Beam server (ports 8080 and 8443) and its pages |
| `scripts/` | Setup, local start and packaging |

Settings are stored in the `screen-display` app data folder. Keep that name, or updates will lose them.

## Getting ready for 2.0

- **Settings export:** the app writes its Canvas and home page settings to `settings-export.json` in its settings folder whenever they change (Canvas settings after Canvas has been opened once). The native 2.0 app imports this file. Notes sent to the remote are left out, and the remote PIN is kept only as a salted hash.
- **Updates:** only 1.x updates are downloaded. A newer major release, or a newest release without 1.x update files, counts as no update.
- **2.0 note:** `update-notice.json` on the main branch controls a note on the home page. It shows only when `"show"` is `true`, and its link may only open this repo's releases page.
