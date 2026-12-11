#!/bin/sh
# client/darkpool.js is the source of truth. host/ and mm/ install standalone (`npm ci`), so they carry committed copies.
set -e
cd "$(dirname "$0")/.."
mkdir -p host/lib mm/lib
cp client/darkpool.js host/lib/darkpool.js
cp client/darkpool.js mm/lib/darkpool.js
(cd client && npx esbuild darkpool.js --bundle --format=iife --global-name=DP --platform=browser --minify --outfile=../frontend/vendor/darkpool.bundle.js --define:global=window)
echo synced
