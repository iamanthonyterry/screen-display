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
