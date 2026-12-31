# Screen Display for Mac (2.0, in progress)

    ./build.sh
    open build/Build/Products/Release/ScreenDisplay.app

Needs Xcode, XcodeGen and Rust. Syphon needs its framework: `pnpm install --frozen-lockfile --ignore-scripts`
then `pnpm run setup` in the repository root fetch it, or point `SYPHON_FRAMEWORK` at a copy; without it the app builds and Syphon says it is missing. A first slice: a writing surface over black or the camera, pens,
picture, text, clock, timer and camera-box layers placed by dragging on the canvas, a layer list (drag to reorder), Beam phones joining and flashing together, a Show Control window (every phone's camera to cut to full screen, their lights, and a light sequencer), titles in Fraunces, scenes changed by cut or fade, looping videos with sound on a chosen device, NDI sources as backgrounds or boxes, a multiview of the scenes, full-screen output on a chosen display, a drawing toolbar at the bottom of the canvas and of the full-screen picture that folds to a pencil in the corner, a side panel in tabs (Show, Picture, Screens, Beam, Remote), NDI (your own source names, and an optional clean feed without the drawing), Syphon, MIDI, on-screen notices, Black, Logo and a test pattern over every output, a cue list with Go and Back (Page Down and Page Up), autosave every two seconds with the outputs that were on restored at the next start, Canopy control (switched on in the side panel, or already on if 1.x had it on; quit 1.x first, as they share port 8791), 1.x's single-key shortcuts
and triple-tap clear, and 1.x's web remote for drawing from a phone or iPad, with the camera and pictures under the drawing
(sent as JPEG frames; 10 Mbit/s a device on the moving test pattern, and a real camera will need more). It saves to `screen-display-engine-dev` in Application Support, not the
released app's folder, and is signed for this computer only.

Unattended check (turns on camera, NDI and full screen, then quits):

    open -n -W --env SD_DATA=/tmp/sd-proof --env SD_PROOF=60 --env SD_PROOF_FILE=/tmp/proof.txt build/Build/Products/Release/ScreenDisplay.app

This development build keeps its data in `screen-display-engine-dev`. It copies `settings-export.json`
(written by 1.1.1) from 1.x's `screen-display` folder; `SD_1X` names another folder.
