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

## Phones without a certificate to install

By default Beam makes its own certificate, which every phone has to install once. With a certificate for a domain your organization owns, phones just scan and join.

1. Pick a name, such as `beam.example.org`.
2. Add a DNS A record pointing it at this Mac's local address (the Beam tab shows it), and reserve that address in your router. Some routers refuse public names that point at local addresses ("DNS rebinding protection").
3. Get a certificate for the name from a public authority. Let's Encrypt's DNS check needs nothing open to the internet.
4. In the Beam tab, under Your domain, enter the name and choose `fullchain.pem` and `privkey.pem`.

The files are copied, so choose them again after each renewal. The private key stays on this Mac.

## Saved shows and first-run setup

The first start asks for the output display, logo and NDI name (again under Screen Display ▸ Set Up Screen Display…). File ▸ Save Show As… (⌘S) writes the scenes and cues to a file, and Open Show… (⌘O) puts one back. The drawing is not saved, and pictures and videos stay in this Mac's settings folder, so a show moved to another Mac misses them.

## Quiz

Beam tab ▸ Open the quiz. Write questions with two to four answers and a time limit, then Start a quiz: phones join from the code on the screen, pick a name and answer with colored buttons. A right answer is worth 1000 points at once and 500 at the last moment. Questions are kept in `quiz.json`. Scores last until the quiz ends, Beam is switched off or the network address changes.
