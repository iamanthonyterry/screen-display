# Screen Display 2.0 (in progress)

The rebuild: React Native (react-native-web) in Electron, one window.
The released 1.x app is the code at the repo root and keeps working as before.

    pnpm install --ignore-scripts && pnpm run setup   # once
    pnpm run next                                     # run 2.0
    pnpm run test:next                                # its tests

Run from source, 2.0 uses its own settings folder (`screen-display-next-dev`). A packaged build would use the
1.x folder, `screen-display`, so Canvas settings carry over. `node next/scripts/tokens.js` regenerates the brand tokens.

## What is in it

A video switcher with drawing on top: sources (camera, NDI, screen or window, picture, color), scenes
(one source, picture in picture, side by side, lower third picture), Preview and Program with Cut and Fade,
multiview, and a choice of what the screen, NDI and Syphon outputs show. Drawing, MIDI and the phone remote
work as Canvas did; half and third width apply to every scene.

Keys: 1–9 put a scene on Preview, Enter cuts, Space fades, Shift 1–9 pick pens.

- `mixer/`: a hidden window that opens each source once and renders every picture. It sends NDI and Syphon,
  draws the screen output window, and streams the interface's monitors over a local WebRTC connection.
- `switcher.js`: the saved sources, scenes and routing, and the fade timing.
- `canvas/engine.js`: the drawing behavior of 1.x `canvas.js`, in a fixed 1920×1080 frame.
- The phone remote uses the 1.x `remote-server.js` and `remote.html`.

Not done yet: video files, text, web pages and audio; Beam feeds and tally; packaging, updates and renaming
an installed app. Beam's settings stay where 1.x keeps them.
