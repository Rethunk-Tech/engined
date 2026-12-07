#!/bin/sh
# fetch-hf.sh CACHE REPO REV MANIFEST: lays REPO at REV out as a Hugging Face hub
# cache under CACHE, one file per `sha256  path` line of MANIFEST, so the offline
# container resolves `main` to REV exactly as a download would have. The
# .engined-complete marker is written last; a spec names it as the artifact, so a
# revision bump names a new marker and the next obtain fetches the new files.
set -eu
cache=$1 repo=$2 rev=$3 manifest=$4
root="$cache/models--$(printf %s "$repo" | sed 's|/|--|g')"
snap="$root/snapshots/$rev"
here=$(dirname -- "$0")
while read -r sha path; do
  [ -f "$snap/$path" ] || sh "$here/fetch.sh" "$snap/$path" "$sha" "https://huggingface.co/$repo/resolve/$rev/$path"
done <"$manifest"
mkdir -p -- "$root/refs"
printf %s "$rev" >"$root/refs/main"
: >"$snap/.engined-complete"
