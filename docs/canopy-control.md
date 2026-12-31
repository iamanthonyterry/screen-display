# Canopy control

Canopy (or any show controller) on the same Mac or another computer on the local network can read Screen Display's status, get events and a small preview picture, and send commands. It's off until someone turns on **Let Canopy control this app** on the home page.

Code: `control-protocol.js` (checks and events, no sockets), `control-server.js` (the connection), and the "Canopy control" section of `main.js`. Canvas commands are run by the Canvas window (`canvas.js`, "Canopy control").

## Finding and pairing

- Port 8791 by default, `ws://<computer>:8791/control`. `GET /info` answers `{ app, name, version, protocol }` without pairing.
- On a Mac the app announces itself over Bonjour as `_screendisplay._tcp`, named "Screen Display on <computer name>", with TXT `protocol` and `version`. On Windows, or when Bonjour doesn't reach, type the address and port into Canopy: the home window's Canopy section shows this computer's network addresses and the port. Use 127.0.0.1 when Canopy runs on the same Mac.
- The pairing key is 12 letters and digits shown as `ABCD-EFGH-JKMN` (no 0, O, 1 or I). Case, dashes and spaces don't matter. **New key** on the home page drops every connection.
- Browsers are refused: a connection that sends an `Origin` header is closed (4003), so a web page on the network can't drive the show.

## Messages

All are JSON text frames.

Server first: `{ "t": "hello", "app", "name", "version", "protocol": 1, "nonce" }`

Client answers within 10 seconds: `{ "t": "auth", "client": "Canopy", "name": "<this Mac>", "proof" }`, where `proof` is HMAC-SHA256 of the nonce text, with the key in capitals and without dashes as the secret, written as hex. The key itself is never sent.

- Right key: `{ "t": "auth", "ok": true }`, then a `status`.
- Wrong key: `{ "t": "auth", "ok": false, "error" }` and close 4001. Five wrong keys from one address block it for a minute.

Then:

| From | Message | Notes |
|---|---|---|
| client | `{ "t": "cmd", "id", "c", ...args }` | Answered by `{ "t": "result", "id", "ok", "already"?, "error"? }`. `already: true` means nothing needed to change. |
| client | `{ "t": "ping" }` | Answered by `{ "t": "pong" }`. |
| server | `{ "t": "status", "status" }` | Whole status, sent whenever it changes. |
| server | `{ "t": "event", "name", "detail"?, "at" }` | See Events. |
| server | `{ "t": "preview", "jpeg", "w", "h", "at" }` | Base64 JPEG of the Canvas output, only after `preview.start`. |

## Commands

| Command | Arguments | Needs |
|---|---|---|
| `status.get` | | |
| `preview.start` | `fps` 1–5 (2), `width` 160–960 (480) | Canvas open, for frames |
| `preview.stop` | | |
| `canvas.open`, `canvas.close` | | |
| `canvas.output` | `target`: `""` (off), `window`, `ndi`, `syphon` or a display id from the status | Canvas open |
| `ndi.size` | `size`: `720`, `1080`, `4k` | |
| `pen.set` | `pen` (number from `canvas.pens`) or `name` | Canvas open |
| `pen.next`, `pen.prev`, `pen.eraser` | | Canvas open |
| `pen.color` | `color` `#rrggbb` (sets and picks the Custom pen) | Canvas open |
| `pen.size` | `size` 0.5–3 | Canvas open |
| `ink.undo`, `ink.clear`, `ink.hide`, `ink.show`, `ink.toggle` | | Canvas open |
| `area.set` | `width`: `full`, `half`, `third`; `side`: `left`, `center`, `right` | Canvas open |
| `background.set` | `mode`: `camera`, `blank`; `color`; `fit`: `contain`, `cover`, `crop`, `fill`; `crop`: `left`, `right`, `top`, `bottom`, `center` | Canvas open |
| `notes.set` | `text` (plain, up to 20,000 characters) | Canvas open |
| `notes.clear` | | Canvas open |
| `notes.size` | `size`: 12, 14, 15, 16, 18, 20, 22, 24, 28, 32, 36, 48 | Canvas open |
| `notes.side` | `side`: `left`, `right`, `top`, `bottom` | Canvas open |
| `remote.set` | `on`: true or false | Canvas open |
| `beam.open`, `beam.close` | | Beam available |
| `beam.mode` | `mode`: `show`, `teams`, `quiz` | Beam open |
| `beam.color` | `color`: `white`, `warm`, `red`, `blue` | Beam open |
| `beam.start` | `bpm` 40–240 (120), `beats` 1–500 (64), `flashes` 1–4 (1) | Beam open |
| `beam.stop` | | Beam open |
| `beam.flash` | `ms` 30–2500 (120) | Beam open |
| `beam.output` | `kind`: `ndi`, `syphon`; `on` | Beam open |

Notes go to every remote page that is open, and to pages that join later, once: a page keeps its own edits after that. They replace what the page had.

`beam.start` sends a steady beat show: one beat every 60000/bpm ms, a quarter of a beat long, starting 3 seconds later. Beam's own window can still send a custom beat list.

Beam's host PIN doesn't block these commands: the app talks to Beam with its own host cookie.

Added in 2.0 (1.x answers "Unknown command"):

| Command | Arguments | Notes |
| --- | --- | --- |
| `blank.set` | `mode`: `off`, `black`, `logo`, `test` | Covers every output. `canvas.blank` in the status says which. |
| `cue.go`, `cue.back` | | Steps through the show's cue list |
| `cue.jump` | `id` | |
| `logo.set` | `file`: a picture already in the settings folder, or empty | |

2.0 answers "not available" to `ndi.size`, the `notes.*` commands, `beam.output` and Beam's `teams` and `quiz` modes.

## Status

```json
{
  "protocol": 1,
  "app": { "name", "version", "platform", "computer" },
  "canvas": {
    "open": true, "ready": true, "hidden": false,
    "pen": { "index", "name", "color", "eraser", "custom" }, "pens": [ ... ], "size": 1, "strokes": 0,
    "area": { "width": "full", "side": "left" },
    "background": { "mode", "color", "fit", "crop", "camera", "cameraLive" },
    "remote": { "on", "running", "viewers", "urls", "notesSide", "noteSize", "notesSent" }
  },
  "output": { "target", "label", "wanted", "note", "error", "ndiSize", "displays": [{ "id", "label" }], "available": { "ndi", "syphon" } },
  "beam": { "available", "reason", "open", "mode", "color", "phones", "joinUrl", "locked", "ndi", "syphon" },
  "clients": [{ "name", "app" }]
}
```

`canvas` has only `open: false` while Canvas is closed. `output.wanted` is the output last asked for, from the home page or a controller; when `target` differs from it, the output was lost.

## Events

`canvas.opened`, `canvas.closed`, `ink.cleared`, `ink.hidden`, `ink.shown`, `pen.changed`, `remote.viewerJoined`, `remote.viewerLeft`, `output.changed`, `output.lost`, `output.back`, `beam.opened`, `beam.closed`, `beam.modeChanged`, `beam.phonesChanged`.

## Keep for 2.0

The rebuild plan sends every input through the same commands. Keep these names and arguments, add new ones beside them, and only add optional fields to the status, so Canopy builds that speak protocol 1 keep working.
