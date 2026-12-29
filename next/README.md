# Screen Display 2.0 (in progress)

The rebuild: React Native (react-native-web) in Electron, one window.
`pnpm start` and the build scripts now make 2.0. The 1.x code stays at the repo root for the parts 2.0 shares and for its tests.

    pnpm install --ignore-scripts && pnpm run setup   # once
    pnpm run next                                     # run 2.0
    pnpm run test:next                                # its tests

Run from source, 2.0 uses its own settings folder (`screen-display-next-dev`). A packaged build would use the
1.x folder, `screen-display`, so Canvas settings carry over. `node next/scripts/tokens.js` regenerates the brand tokens.

## What is in it

A video switcher with drawing on top: sources (camera, NDI, screen or window, picture, color), scenes
(one source, picture in picture, side by side, lower third picture), Preview and Program with Cut and Fade,
multiview, and a choice of what the screen and NDI outputs show. Drawing, MIDI and the phone remote
work as Canvas did; half and third width apply to every scene.

Keys: 1–9 put a scene on Preview, Enter cuts, Space fades, Shift 1–9 pick pens.

- `mixer/`: a hidden window that opens each source once and renders every picture. It sends NDI,
  draws the screen output window, and streams the interface's monitors over a local WebRTC connection.
- `switcher.js`: the saved sources, scenes and routing, and the fade timing.
- `canvas/engine.js`: the drawing behavior of 1.x `canvas.js`, in a fixed 1920×1080 frame.
- The phone remote uses the 1.x `remote-server.js` and `remote.html`.

## Certificate and PINs

Upload your organization's publicly trusted certificate and key in the Beam tab, and point the domain at this computer.
Phones cannot join Beam without one. With it, the drawing remote and control from other devices are encrypted;
without it the drawing remote still works and warns that it is not. PINs are stored as salted hashes, so a PIN can be
changed but not shown again.

## Beam

Turn on **Beam** to start the phone server (the same `beam/server.mjs` 1.x runs). Phones join by the code, their
cameras are in the switcher (the **Phones** view under Program, the scene editor and the outputs), and each phone on
air or in Preview says so. Light show, MIDI clock, team picker, quiz, join code, show check, host PIN and own
domain are in the Beam tab. Team and quiz screens are a source called **Beam screen**: put it on air with Cut or Fade.

- `beam.js`: starts and stops the server and passes its events on. It never joins a server it did not start.
- `mixer/phones.js`: takes the phones' video. `beam-show.js`: tempo, MIDI clock, phone health and the show check.

Differences from 1.x: one screen window instead of several; output windows do not switch to the team or quiz
screen by themselves; Beam's saved MIDI input and join-code options start fresh (MIDI input is the one under Controls).

## Running a service

Sources also include video files, text, and a clock or countdown. Build a cue list in **Cues**, then run it with
**Go** and **Back** (Page Down and Page Up, which presentation clickers send). **Live** hides everything that edits.
**Black** and **Logo** cover every output and leave Program as it was. **Show** saves, copies and opens shows.
A restart comes back to the same show, cue, outputs and countdowns. Drawing has shapes, arrows and a spotlight.

NDI carries no sound. Pictures and videos stay in this computer's settings folder.

Not done yet: web page and audio-only sources; one server and PIN for Beam and the drawing remote;
signing and installing a release, and the update from 1.1.0, are not tried.
