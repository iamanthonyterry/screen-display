# Screen Display engine (2.0, in progress)

The shared Rust engine for Screen Display 2.0: a show canvas made of layers, with a writing
surface over a blank screen or a picture, Beam's join code as a layer, scenes, and both ways of
running a show (Preview/Program, or one canvas with Live and Edit). Native apps (SwiftUI/AppKit on
the Mac, WinUI 3 on Windows) will sit on top of it. The 1.x app at the repo root is untouched, and
the Electron 2.0 drafts (PRs 7 to 12) are kept only as the spec.

Plan: Mossy HQ, `Ideas/2026-12-30 Screen Display 2.0 native rebuild plan`.

## Crates

- `sd-core`: the show model and commands. No I/O, no GPU. Every input (the apps, MIDI, the iPad
  remote, Canopy, Beam) changes the show only through `Show::apply`. Command names and arguments
  follow Canopy control protocol 1 (PR 14, `docs/canopy-control.md`), and `protocol::handle` answers
  protocol 1 `cmd` messages, so Canopy keeps working.
- `sd-render`: the GPU compositor on wgpu (Metal on Mac, Direct3D 12 on Windows, Vulkan elsewhere).
  Backgrounds, pictures, the join code, the ink (smoothed like 1.x, width follows pen pressure,
  4x multisampled, see-through pens never darken where a stroke crosses itself, a real eraser),
  fades between scenes, a clean feed without the drawing, and readback for NDI packed to UYVY on
  the GPU without ever waiting on it.
- `sd-net`: the shared show hub every input goes through, and the Canopy control connection,
  protocol 1 exactly as 1.1 serves it (pairing key with HMAC proof, `/info`, Bonjour
  `_screendisplay._tcp`, status, events, commands, preview pictures, browsers refused, five wrong
  keys block an address for a minute, a new key drops every connection).
- `sd-cli`: runs the engine with no window: `render` draws a show file to a PNG, `bench` is the
  phase 0 speed test, `serve` lets Canopy pair with and control the engine.

## Run

    cd engine
    cargo test                       # model tests, and picture tests on whatever GPU is there
    cargo run --release -p sd-cli -- bench --size 1080 --seconds 1800 --outputs 2
    cargo run --release -p sd-cli -- bench --size 2160 --seconds 180 --outputs 2 --report bench-4k.json
    cargo run --release -p sd-cli -- render show.json out.png --images <folder> --join-url <url>
    cargo run --release -p sd-cli -- serve --key ABCD-EFGH-JKMN   # then add it in Canopy

On Linux without a graphics card, install a software Vulkan (`mesa-vulkan-drivers`) to run the
picture tests; that is what CI uses.

## The speed test

If the graphics card falls behind, frames are skipped (and counted) rather than queued up.

Two outputs at 30 frames a second: Program with the drawing and a clean feed without it, both read
back every frame as NDI would need. The show has a picture background, the join code, someone
drawing 120 points a second, and a one-second fade between two scenes every 5 seconds. It reports
late frames, CPU work per frame, frames received and dropped per output, and the time from drawing a
frame to its bytes being ready. The Electron spike's numbers to match or beat on the M1 Max:
1080p p50 about 35 ms, 4K p50 about 80 ms, nothing dropped.

Not in it yet: a real camera and NDI in, and sending over NDI. Those need the NDI SDK and the
platform video code (`sd-media`, `sd-ndi`), which come next.

## Not done yet

Text layers and captions, glow as a true blur (now two faint wider passes), camera, video and NDI
sources, the iPad remote and Beam servers, saving shows, and the apps. Protocol 1 commands for
outputs, notes, the remote and Beam answer "not available in 2.0 yet" until those parts exist.
