#!/bin/sh
# Builds the engine, its Swift bindings and the app. NDI's library and Syphon's framework are copied
# in when they are here.
set -e
cd "$(dirname "$0")"
export MACOSX_DEPLOYMENT_TARGET=15.0
(cd ../../engine && cargo build --release -p sd-ffi && cargo run -q --release -p sd-ffi --bin uniffi-bindgen -- generate --library target/release/libsd_ffi.a --language swift --no-format --out-dir ../apps/mac/Generated)
xcodegen generate -q
xcodebuild -project ScreenDisplay.xcodeproj -scheme ScreenDisplay -configuration Release -derivedDataPath build -quiet "$@" build
app=build/Build/Products/Release/ScreenDisplay.app
ndi="/Library/NDI SDK for Apple/lib/macOS/libndi.dylib"
if [ -f "$ndi" ]; then
  mkdir -p "$app/Contents/Frameworks"
  cp "$ndi" "$app/Contents/Frameworks/"
  codesign -f -s - "$app/Contents/Frameworks/libndi.dylib"
  codesign -f -s - "$app"
fi
# Syphon's framework: the one `pnpm run setup` fetches for 1.x (pinned there), or SYPHON_FRAMEWORK.
syphon="${SYPHON_FRAMEWORK:-../../node_modules/node-syphon/dist/Frameworks/Syphon.framework}"
if [ -d "$syphon" ]; then
  mkdir -p "$app/Contents/Frameworks"
  rm -rf "$app/Contents/Frameworks/Syphon.framework"
  cp -R "$syphon" "$app/Contents/Frameworks/"
  codesign -f -s - "$app/Contents/Frameworks/Syphon.framework"
  codesign -f -s - "$app"
fi
echo "Built $PWD/$app"
