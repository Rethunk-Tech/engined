#!/usr/bin/env bash
# Builds engined-linux-<amd64|arm64>.tar.gz: the compiled binary, engines/, and systemd units whose
# /@ENGINED_LIBEXEC@ `engined install` replaces with the folder it was unpacked to.
# Usage: packaging/linux/build.sh <x64|arm64> <outdir>
set -euo pipefail

arch="${1:?usage: build.sh <x64|arm64> <outdir>}"
out="$(mkdir -p "${2:?usage: build.sh <x64|arm64> <outdir>}" && cd "$2" && pwd)"
case "$arch" in
x64) ARCH=amd64 ;;
arm64) ARCH=arm64 ;;
*)
  echo "build.sh: arch must be x64 or arm64" >&2
  exit 2
  ;;
esac

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$REPO_ROOT"

work="$(mktemp -d "${TMPDIR:-/var/tmp}/engined-linux.XXXXXX")"
trap 'rm -rf "$work"' EXIT

# bun --compile embeds the config UI's page and hashed assets, so the one file is the whole program.
bun build src/main.ts --compile --splitting --target="bun-linux-$arch" \
  --define "ENGINED_COMMIT=\"${ENGINED_COMMIT:-unknown}\"" --outfile "$work/engined"

mtime="$(git -C "$REPO_ROOT" log -1 --format=%ct)"
# The tree installDir() finds beside the binary: engines/, the Caddyfile and a bunx wrapper that
# re-enters the binary as bun.
arc="$work/archive"
install -Dm0755 "$work/engined" "$arc/engined"
install -Dm0755 /dev/stdin "$arc/bunx" <<'WRAPPER'
#!/bin/sh
BUN_BE_BUN=1 exec "$(dirname "$(readlink -f "$0")")/engined" x "$@"
WRAPPER
install -Dm0644 deploy/Caddyfile.cursor "$arc/Caddyfile.cursor"
cp -R --no-preserve=ownership engines "$arc/engines"
find "$arc/engines" -name __pycache__ -prune -exec rm -rf {} +
# The archive's units name @ENGINED_LIBEXEC@ for wherever it is unpacked; the Homebrew formula
# substitutes its own path.
(
  # shellcheck source=/dev/null
  source scripts/install.sh
  resolve_paths
  lib=/@ENGINED_LIBEXEC@
  export BUN_PATH=$lib/engined BUNX_PATH=$lib/bunx DOCKER_PATH=/usr/bin/docker
  export UNIT_INSTALL_DIR=$lib UNIT_STATE_DIR=%S/engined UNIT_CONFIG_DIR=%h/.config/engined
  install -d "$arc/systemd"
  for unit in engined.service engined-configsvc.service engined-probe.service engined-probe.timer engined-tls.service; do
    render_unit_file "$unit.in" "$arc/systemd/$unit"
  done
  # What `engined install` enables; engined-tls stays opt-in.
  printf '%s\n' engined.service engined-configsvc.service engined-probe.timer >"$arc/systemd/enable"
)
sed -i \
  -e 's|^ConditionPathExists=\(/@ENGINED_LIBEXEC@\)/main\.js|ConditionPathExists=\1/engined|' \
  -e 's|^\(Exec[A-Za-z]*=/@ENGINED_LIBEXEC@/engined\) /@ENGINED_LIBEXEC@/main\.js|\1|' \
  "$arc"/systemd/*
if grep -l 'main\.js' "$arc"/systemd/*; then
  echo "build.sh: an archive unit still names main.js" >&2
  exit 1
fi
tar --sort=name --owner=0 --group=0 --numeric-owner --mtime="@$mtime" \
  -C "$arc" -cf - . | gzip -n >"$out/engined-linux-${ARCH}.tar.gz"
ls -l "$out/engined-linux-${ARCH}.tar.gz"
