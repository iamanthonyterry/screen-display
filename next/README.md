# Screen Display 2.0 (in progress)

The rebuild: React Native (react-native-web) in Electron, one window.
The released 1.x app is the code at the repo root and keeps working as before.

    pnpm install --ignore-scripts && pnpm run setup   # once
    pnpm run next                                     # run 2.0
    pnpm run test:next                                # its tests

Run from source, 2.0 uses its own settings folder (`screen-display-next-dev`). A packaged build would use the
1.x folder, `screen-display`, so Canvas settings carry over. `node next/scripts/tokens.js` regenerates the brand tokens.

## What is in it

Everything Canvas does: drawing, pens and eraser, camera with fit and crop, blank color, half and third width,
MIDI with learn, the phone remote, and display, NDI and Syphon outputs.

- `canvas/engine.js`: the behavior of 1.x `canvas.js`, drawing in a fixed 1920×1080 frame.
- `mixer-preload.js`: the NDI picture, sent as UYVY, or RGBA when part of the frame is see-through.
- Display and Syphon outputs use the 1.x `output.html` and `syphon.js`; the remote uses `remote-server.js` and `remote.html`.

Not done yet: switcher, Beam, packaging, updates and renaming an installed app. Beam's settings stay where 1.x keeps them.
