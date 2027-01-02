#!/bin/sh
# Builds, signs, notarizes and zips the app, and writes the appcast.xml installed copies update
# from. Uploads the app to Apple. Publish both files on the release tagged v<version>.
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
# Sparkle's parts, from the inside out.
sparkle="$app/Contents/Frameworks/Sparkle.framework"
[ -e "$sparkle" ] || { echo "Sparkle.framework is missing from the app" >&2; exit 1; }
for part in XPCServices/Installer.xpc XPCServices/Downloader.xpc Autoupdate Updater.app; do
  codesign -f --timestamp -o runtime --preserve-metadata=entitlements -s "$id" "$sparkle/Versions/B/$part"
done
codesign -f --timestamp -o runtime -s "$id" "$sparkle"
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
# The appcast is signed with the Sparkle key in this Mac's keychain, over the final zip.
rm -rf build/appcast && mkdir -p build/appcast
cp "$zip" build/appcast/
build/SourcePackages/artifacts/sparkle/Sparkle/bin/generate_appcast \
  --download-url-prefix "https://github.com/iamanthonyterry/screen-display/releases/download/v$version/" build/appcast
grep -q sparkle:edSignature build/appcast/appcast.xml || { echo "The appcast is not signed" >&2; exit 1; }
echo "Made $PWD/$zip and $PWD/build/appcast/appcast.xml"
