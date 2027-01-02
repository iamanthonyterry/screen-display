#!/bin/sh
# Puts Syphon.framework in Vendor/, from a pinned release checked against its hash.
set -e
cd "$(dirname "$0")"
[ -d Vendor/Syphon.framework ] && exit 0
zip=$(mktemp)
trap 'rm -f "$zip"' EXIT
curl -fsSL -o "$zip" "https://github.com/benoitlahoz/node-syphon/releases/download/v1.1.5/SyphonFramework.zip"
echo "9d31b2c4c079ab5d2b9260c155e964eb238cf889620e2eb86c8d9c6aa4e5ff08  $zip" | shasum -a 256 -c - >/dev/null
mkdir -p Vendor
ditto -x -k "$zip" Vendor
