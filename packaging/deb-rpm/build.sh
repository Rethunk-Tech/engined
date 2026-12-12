#!/usr/bin/env bash
# Builds engined_<version>_<arch>.deb and engined-<version>-1.<arch>.rpm for one architecture.
# Usage: packaging/deb-rpm/build.sh <x64|arm64> <outdir>
# Needs bun, curl, sha256sum. nfpm is downloaded (pinned) into a scratch directory, never onto PATH.
set -euo pipefail

NFPM_VERSION=2.48.0
NFPM_SHA256_x64=6d7f9a28b2f397934403950fcbba83f598b08d02edbe79a0815b3b4897341750
NFPM_SHA256_arm64=a9a75213763783b7669719e505474c748c5ad7dc66591a195619deb50f85c2f4

arch="${1:?usage: build.sh <x64|arm64> <outdir>}"
out="$(mkdir -p "${2:?usage: build.sh <x64|arm64> <outdir>}" && cd "$2" && pwd)"
case "$arch" in
x64) export ARCH=amd64 ;;
arm64) export ARCH=arm64 ;;
*)
  echo "build.sh: arch must be x64 or arm64" >&2
  exit 2
  ;;
esac
# nfpm runs on this machine, whatever architecture it packages for.
case "$(uname -m)" in
x86_64) nfpm_os_arch=x86_64 sha="$NFPM_SHA256_x64" ;;
aarch64 | arm64) nfpm_os_arch=arm64 sha="$NFPM_SHA256_arm64" ;;
*)
  echo "build.sh: no pinned nfpm for $(uname -m)" >&2
  exit 2
  ;;
esac

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

REPO_ROOT="$(cd "$HERE/../.." && pwd)"
cd "$REPO_ROOT"
VERSION="$(bun -e 'console.log(require("./package.json").version)')"
export VERSION

work="$(mktemp -d "${TMPDIR:-/var/tmp}/engined-pkg.XXXXXX")"
trap 'rm -rf "$work"' EXIT
STAGE="$work/stage"
export STAGE

tarball="nfpm_${NFPM_VERSION}_Linux_${nfpm_os_arch}.tar.gz"
curl -fsSL -o "$work/$tarball" "https://github.com/goreleaser/nfpm/releases/download/v${NFPM_VERSION}/$tarball"
echo "$sha  $work/$tarball" | sha256sum -c --quiet
tar -xzf "$work/$tarball" -C "$work" nfpm

# bun --compile embeds the config UI's page and hashed assets, so the one file is the whole program.
bun build src/main.ts --compile --splitting --target="bun-linux-$arch" \
  --define "ENGINED_COMMIT=\"${ENGINED_COMMIT:-unknown}\"" --outfile "$work/engined"

# Prebuilt archive for GitHub releases (engined-linux-{amd64,arm64}.tar.gz).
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
# substitutes its own path and tells the user to link them.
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
  # What a fresh install enables, as the deb/rpm install message lists it.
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

install -Dm0755 "$work/engined" "$STAGE/usr/bin/engined"
# A compiled bun binary acts as bun when BUN_BE_BUN=1, so `x` is bunx.
install -Dm0755 /dev/stdin "$STAGE/usr/lib/engined/bunx" <<'WRAPPER'
#!/bin/sh
BUN_BE_BUN=1 exec /usr/bin/engined x "$@"
WRAPPER
install -Dm0644 deploy/Caddyfile.cursor "$STAGE/usr/lib/engined/Caddyfile.cursor"
cp -R --no-preserve=ownership engines "$STAGE/usr/lib/engined/engines"
find "$STAGE/usr/lib/engined/engines" -name __pycache__ -prune -exec rm -rf {} +

# install.sh's own renderer, so the units cannot drift from the templates. The binary is its own
# entry point, so the "<bun> main.js" pair collapses to the binary.
(
  # shellcheck source=/dev/null
  source scripts/install.sh
  resolve_paths
  export BUN_PATH=/usr/bin/engined BUNX_PATH=/usr/lib/engined/bunx DOCKER_PATH=/usr/bin/docker
  export UNIT_INSTALL_DIR=/usr/lib/engined UNIT_STATE_DIR=%S/engined UNIT_CONFIG_DIR=%h/.config/engined
  install -d "$STAGE/usr/lib/systemd/user"
  for unit in engined.service engined-configsvc.service engined-probe.service engined-probe.timer engined-tls.service; do
    render_unit_file "$unit.in" "$STAGE/usr/lib/systemd/user/$unit"
  done
  install_completions "$STAGE/usr/share/bash-completion/completions" \
    "$STAGE/usr/share/zsh/site-functions" "$STAGE/usr/share/fish/vendor_completions.d" \
    "$STAGE/usr/share/man/man1" bun "$REPO_ROOT/src/main.ts"
  gzip -9n "$STAGE/usr/share/man/man1/engined.1"
)
sed -i \
  -e 's|^ConditionPathExists=/usr/lib/engined/main\.js|ConditionPathExists=/usr/bin/engined|' \
  -e 's|^\(Exec[A-Za-z]*=/usr/bin/engined\) /usr/lib/engined/main\.js|\1|' \
  "$STAGE"/usr/lib/systemd/user/*
if grep -l 'main\.js' "$STAGE"/usr/lib/systemd/user/*; then
  echo "build.sh: a rendered unit still names main.js" >&2
  exit 1
fi

install -Dm0644 config.example.toml "$STAGE/usr/share/engined/config.example.toml"
install -Dm0644 config.schema.json "$STAGE/usr/share/engined/config.schema.json"
install -Dm0644 HUMANS.md "$STAGE/usr/share/doc/engined/HUMANS.md"
cp -R --no-preserve=ownership docs/. "$STAGE/usr/share/doc/engined/"
install -Dm0644 LICENSE "$STAGE/usr/share/doc/engined/copyright"
install -Dm0644 THIRD_PARTY_NOTICES.md "$STAGE/usr/share/doc/engined/THIRD_PARTY_NOTICES.md"

sed -e "s|\${STAGE}|$STAGE|g" -e "s|\${HERE}|$HERE|g" "$HERE/nfpm.yaml" >"$work/nfpm.yaml"
for fmt in deb rpm; do
  "$work/nfpm" package --config "$work/nfpm.yaml" --packager "$fmt" --target "$out/"
done
ls -l "$out"
