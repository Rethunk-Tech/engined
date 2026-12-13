#!/usr/bin/env bash
# Build the Windows installer from the folder the release zips.
#
#   build.sh <version> <folder> <out.exe>
#
# <folder> holds engined.exe and what ships beside it. Needs makensis
# (Debian/Ubuntu `nsis`, Fedora `mingw32-nsis`).
set -euo pipefail

if [[ $# -ne 3 ]]; then
  echo "usage: ${0##*/} <version> <folder> <out.exe>" >&2
  exit 2
fi
version="$1"
src="$(cd "$2" && pwd)"
out="$(cd "$(dirname "$3")" && pwd)/$(basename "$3")"
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

[[ -f "$src/engined.exe" ]] || { echo "no engined.exe in $src" >&2; exit 1; }

# The version resource takes four numbers only: a prerelease suffix (0.6.0-rc1) stays in the display version.
makensis -V2 -NOCD \
  "-DVERSION=$version" "-DVIVERSION=${version%%-*}" "-DSRCDIR=$src" "-DOUTFILE=$out" \
  "$here/engined.nsi"
test -s "$out"
