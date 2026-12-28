# Phase 0 spike

Throwaway test: a React Native (react-native-web) interface in Electron mixing a camera and an NDI source with drawing,
out to a display window and two NDI sources (Program with drawing, Clean without). Not part of the released app.

From the repo root: `pnpm install --ignore-scripts && pnpm run setup`. Then in this folder:

    pnpm install --ignore-workspace --ignore-scripts
    pnpm test
    pnpm start
    pnpm run measure -- --minutes=30
    pnpm run measure -- --minutes=3 --size=2160

macOS asks for Camera and Local Network access on the first run; if you allow the camera after 15 seconds, open the app again. The report is written to `dist/`.
Latency is measured from the test source sending a frame to another process receiving it from each output,
so it includes two NDI hops on one machine. It does not include camera or display delay.

## Results, 2026-12-28 (M1 Max, fake camera, one built-in screen, NDI on the same Mac)

| | 1080p30, 30 min | 4K30, 3 min |
|---|---|---|
| Late compositor ticks | 0 of 54,002 | 14 of 5,389 |
| Output frames the app dropped (both NDI outputs) | 0 | 1,619 |
| Frames received per NDI output | 53,366 | about 4,030 |
| Source frames skipped / repeated | 19 / 19 | 1,400-1,600 / 700-860 |
| Latency p50 / p99 / max | 39-41 / 43-46 / 126-136 ms | 145-150 / 191 / 256-278 ms |
| CPU (as Electron reports it) | 10% | 28% |

Memory did not grow. The fake camera delivers about 20 frames a second, so a real 30 fps camera is a heavier load.

## Why 4K did not keep up, and the fix

Both outputs were read back from the GPU and sent as RGBA, 33 MB each. The copy back runs on the window's main thread
(12.8 ms each), and sending took twice as long with two outputs (21 ms against 10 ms), as if they queue. From the
frame rate reached, each output needed about 39 ms of a 33 ms frame. One output on its own dropped nothing. Turning off
the receivers or the ink, or a bigger thread pool, changed nothing. The outputs are now packed as UYVY in the shader:
half the bytes, and no alpha, which they did not need.

| 4K30, 3 min |
|---|---|---|
| Late compositor ticks | 0 of 54,002 | 14 of 5,389 |
| Output frames the app dropped (both NDI outputs) | 0 | 1,619 |
| Frames received per NDI output | 53,366 | about 4,030 |
| Source frames skipped / repeated | 19 / 19 | 1,400-1,600 / 700-860 |
| Latency p50 / p99 / max | 39-41 / 43-46 / 126-136 ms | 145-150 / 191 / 256-278 ms |
| CPU (as Electron reports it) | 10% | 28% |

Memory did not grow. The fake camera delivers about 20 frames a second, so a real 30 fps camera is a heavier load.

## Why 4K did not keep up, and the fix

Both outputs were read back from the GPU and sent as RGBA, 33 MB each. The copy back runs on the window's main thread
(12.8 ms each) and the two sends went one after the other (about 10 ms each), so each output needed about 39 ms of a
33 ms frame. One output on its own dropped nothing. Turning off the receivers or the ink, or a bigger thread pool,
changed nothing. The outputs are now packed as UYVY in the shader: half the bytes, and no alpha, which they did not need.

| 4K30, 3 min | RGBA (table above) | UYVY |
|---|---|---|
| Output frames the app dropped | 1,619 | 0 |
| Frames received per NDI output | about 4,030 | 4,767 (every frame in the probe's window) |
| Copy back / send, p50 | 12.8 / 21 ms (1 min run) | 6.6 / 6.6 ms |
| Latency p50 / p99 | 145-150 / 191 ms | 79-83 / 90-93 ms |
| Late ticks / CPU | 14 / 28% | 0 / 20% |

1080p30, 1 min with UYVY: nothing dropped, latency p50 34-35 ms, CPU 7%. The test source's orange (255,128,0) arrives
as 249,126,2.

Still open at 4K: about 1 output frame in 9 repeats the previous source frame. Source frames arrive unevenly and some
are overwritten before the compositor uses them; why it happens at 4K and hardly at 1080p is not confirmed. A small
input buffer or NDI's frame sync would likely fix it; not tried.

The switches used to find this: `--outputs=1`, `--no-probes`, `--static-ink`, `--label=name`. The report includes the
milliseconds each stage took.

Checked by eye on saved frames with the earlier RGBA outputs: camera and NDI blend mid-fade, NDI colors are correct, ink is in Program and the display
window and absent from Clean, and the display window keeps updating. With UYVY outputs, ink in Program and not in
Clean was checked again; a mid-fade blend was not.

Design finding: loading `grandi` in the window needs `nodeIntegration` on and context isolation off. The real app should
keep that in a mixer window that loads only local files, apart from the interface and anything phones or remotes reach.
Not tested: real camera, an external display, frame delivery to the display window, NDI over a network, the service Mac.
