# Screen Display 2.0 (in progress)

The rebuild: React Native (react-native-web) in Electron, one window. "Screen Display" is a working name.
The released 1.x app is the code at the repo root and is not affected by anything here.

    pnpm install --ignore-scripts && pnpm run setup   # once
    pnpm run next                                     # run 2.0
    pnpm run test:next                                # its tests, including settings carried over from 1.x

Run from source, 2.0 uses its own settings folder (`screen-display-next-dev`). A packaged build would use the
1.x folder, `screen-display`, so Canvas settings carry over. `node next/scripts/tokens.js` regenerates the brand tokens.

Not done yet: packaging, updates and the rename of an installed app. Beam's own settings stay where 1.x keeps them.
