# Phase 0 spike

Throwaway test: a React Native (react-native-web) interface in Electron mixing a camera and an NDI source with drawing,
out to a display window and two NDI sources (Program with drawing, Clean without). Not part of the released app.

From the repo root: `pnpm install --ignore-scripts && pnpm run setup`. Then in this folder:

    pnpm install --ignore-workspace
    pnpm test
    pnpm start
    pnpm run measure -- --minutes=30
    pnpm run measure -- --minutes=3 --size=2160

macOS asks for Camera and Local Network access on the first run. The report is written to `dist/`.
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

Memory did not grow. 1080p holds; 4K does not.
Not tested: real camera, an external display, frame delivery to the display window, NDI over a network, the service Mac.
