# Screen Display

A Mac app for a screen in a room: one canvas you draw on, over a blank background, a picture, video, camera or NDI, with scenes and cues. Phones on the same Wi-Fi join as a light show, camera feeds or a quiz. It sends to a display, NDI and Syphon, and Canopy can control it.

Needs an Apple silicon Mac with macOS 15 or later.

- [The Mac app](apps/mac/README.md): build, use and release.
- [The engine](engine/README.md): the Rust crates and their tests.
- [Canopy control](docs/canopy-control.md): the protocol.

The web pages the app serves are `beam/public/` (phones) and `remote.html` (drawing remote).

## Test

```bash
cd engine && cargo test
```

```bash
node --test beam/join.test.mjs
```
