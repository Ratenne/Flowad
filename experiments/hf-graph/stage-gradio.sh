#!/bin/sh
# Stage a separate candidate directory. Never push to a Space.
set -eu
dest=${1:?supply a new directory}
[ ! -e "$dest" ] || { echo 'Destination must not exist' >&2; exit 1; }
here=$(cd "$(dirname "$0")" && pwd)
mkdir -p "$dest"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"; if [ -n "${cid:-}" ]; then docker rm "$cid" >/dev/null; fi' EXIT
git clone -q https://huggingface.co/spaces/Ratenne/flowad-osrm-validation "$tmp/source"
git -C "$tmp/source" checkout -q 9ab77e6deb8f6d9ef51099300a74dbd6d9af4fa2
git -C "$tmp/source" apply "$here/gradio-prebuilt.patch"
cp "$tmp/source/app.py" "$tmp/source/README.md" "$dest/"
cid=$(docker create flowad-graph:candidate)
docker cp "$cid:/graph" "$dest/graph"
# Verify data at staging time, rather than scanning 1+ GB on every wake.
(cd "$dest/graph" && shasum -a 256 -c SHA256SUMS >/dev/null)
curl -fsSL --retry 2 -o "$tmp/bin.tgz" https://github.com/Project-OSRM/osrm-backend/releases/download/v5.27.1/node_osrm-v5.27.1-node-v108-linux-x64-Release.tar.gz
(cd "$tmp" && echo 'a77a2cada900ecb0725a776dc6317a0c8312c5e49ec8b20776d06ffb90f356f8  bin.tgz' | shasum -a 256 -c -)
tar -xzf "$tmp/bin.tgz" -C "$dest" binding/osrm-routed 'binding/libtbb.so.12' 'binding/libtbb.so.12.3' 'binding/libtbbmalloc.so.2' 'binding/libtbbmalloc.so.2.3' 'binding/libtbbmalloc_proxy.so.2' 'binding/libtbbmalloc_proxy.so.2.3'
# Store ordinary files: Hub large-file checkouts must not depend on tar symlinks.
for lib in "$dest"/binding/*.so.*; do
 if [ -L "$lib" ]; then cp -L "$lib" "$lib.copy" && mv "$lib.copy" "$lib"; fi
done
cat > "$dest/graph/SOURCE.txt" <<'NOTICE'
South Korea road database. © OpenStreetMap contributors, ODbL 1.0.
https://www.openstreetmap.org/copyright
Source extract: https://download.geofabrik.de/asia/south-korea.html
Transformation: OSRM v5.27.1 car profile, MLD extract, partition and customize.
NOTICE
printf '%s\n' 'graph/korea.osrm.* filter=lfs diff=lfs merge=lfs -text' 'binding/* filter=lfs diff=lfs merge=lfs -text' > "$dest/.gitattributes"
