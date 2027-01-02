#!/bin/sh
# Builds, signs, notarizes and zips the app for other computers. Uploads it to Apple.
# Needs the Developer ID certificate and a notarytool keychain profile.
set -e
cd "$(dirname "$0")"
id="${SIGN_ID:-Developer ID Application: Roses as Humans LLC (GAYT638PXY)}"
profile="${NOTARY_PROFILE:-AC_PASSWORD}"
./fetch-syphon.sh
./build.sh
app=build/Build/Products/Release/ScreenDisplay.app
# build.sh goes on without these; a release must not.
for f in libndi.dylib Syphon.framework; do
  [ -e "$app/Contents/Frameworks/$f" ] || { echo "$f is missing from the app" >&2; exit 1; }
  codesign -f --timestamp -o runtime -s "$id" "$app/Contents/Frameworks/$f"
done
codesign -f --timestamp -o runtime --entitlements release.entitlements -s "$id" "$app"
codesign --verify --deep --strict "$app"
version=$(/usr/libexec/PlistBuddy -c 'Print CFBundleShortVersionString' "$app/Contents/Info.plist")
zip="build/ScreenDisplay-$version-mac.zip"
ditto -c -k --keepParent "$app" "$zip"
xcrun notarytool submit "$zip" --keychain-profile "$profile" --wait | tee build/notary.log
grep -q "status: Accepted" build/notary.log
xcrun stapler staple "$app"
spctl -a -vv "$app"
rm "$zip"
ditto -c -k --keepParent "$app" "$zip"
echo "Made $PWD/$zip"
