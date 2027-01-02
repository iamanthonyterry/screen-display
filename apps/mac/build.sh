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
# The app icon, made into the Mac's format.
icons=build/AppIcon.iconset
mkdir -p "$icons" "$app/Contents/Resources"
for size in 16 32 128 256 512; do
  sips -z $size $size ../../build/icon.png --out "$icons/icon_${size}x$size.png" >/dev/null
  sips -z $((size * 2)) $((size * 2)) ../../build/icon.png --out "$icons/icon_${size}x$size@2x.png" >/dev/null
done
iconutil -c icns "$icons" -o "$app/Contents/Resources/AppIcon.icns"
# The terms (also shown in the About window) and the licenses of what is inside.
res="$app/Contents/Resources"
cp LICENSE.txt NOTICES.txt "$res/"
textutil -convert rtf -output "$res/Credits.rtf" LICENSE.txt
python3 third-party.py > "$res/Third-party licenses.txt"
cp -f build/SourcePackages/checkouts/Sparkle/LICENSE "$res/Sparkle-LICENSE.txt"
nditerms="/Library/NDI SDK for Apple/lib/macOS/libndi_licenses.txt"
[ -f "$nditerms" ] && cp "$nditerms" "$res/"
codesign -f -s - "$app"
ndi="/Library/NDI SDK for Apple/lib/macOS/libndi.dylib"
if [ -f "$ndi" ]; then
  mkdir -p "$app/Contents/Frameworks"
  cp "$ndi" "$app/Contents/Frameworks/"
  codesign -f -s - "$app/Contents/Frameworks/libndi.dylib"
  codesign -f -s - "$app"
fi
# Syphon's framework: the one ./fetch-syphon.sh puts in Vendor/, or SYPHON_FRAMEWORK.
syphon="${SYPHON_FRAMEWORK:-Vendor/Syphon.framework}"
if [ -d "$syphon" ]; then
  mkdir -p "$app/Contents/Frameworks"
  rm -rf "$app/Contents/Frameworks/Syphon.framework"
  cp -R "$syphon" "$app/Contents/Frameworks/"
  codesign -f -s - "$app/Contents/Frameworks/Syphon.framework"
  codesign -f -s - "$app"
fi
echo "Built $PWD/$app"
