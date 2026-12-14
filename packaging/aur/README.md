# AUR packaging

Push targets for `engined` (release tag) and `engined-git` (main). No `-bin`
package. `release.sh` pushes `engined` by name only.

`LICENSE` is 0BSD for these sources (a non-0BSD licence blocks official-repo
promotion). Each push copies it with `PKGBUILD`, `.SRCINFO` and `engined.install`.

`package()` renders units via `scripts/install.sh` `render_unit_file`
(`/usr/lib/engined`, state `%S/engined`).

## Release

Entries under `## [Unreleased]` in `CHANGELOG.md`, then:

```sh
rgit release v0.1.0
```

rgit dates the changelog, bumps `package.json`, gates, pushes main and the
tag (its annotation is the changelog section), then runs `release.sh` as its
hook (`.rgit.toml`). The hook waits on the release workflow, writes the asset
sha256 into `packaging/aur/engined/PKGBUILD`, regenerates `.SRCINFO`,
commits `chore(aur): engined <version>` and pushes `engined` to the AUR; rgit
lands that commit. The checksum cannot exist before the workflow. Rerun the
same `rgit release` after a failed step: it resumes at the hook.

Needs Docker (`archlinux:base-devel`), `gh`, and an AUR SSH key (never in
GitHub).

`engined-git`: `git describe`, `bun install --frozen-lockfile`. Hand-push;
`makepkg --printsrcinfo`. Verify on a fresh clone — RPC and cgit lag.
