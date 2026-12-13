# Running engined

Install, configure, operate and remove engined on a workstation. Deep reference
is under [`docs/`](docs/) and linked from [README.md](README.md).

## Prerequisites

- Linux with `systemd --user`, or Windows 10/11 x64 for chat engines only ([Windows](#windows)). There is no macOS build.
- Docker running, with your user in the `docker` group. A user service only sees a new group after the user manager restarts, so after `sudo usermod -aG docker $USER` log out and back in (or `sudo systemctl restart user@$(id -u)`); until then engines read `unavailable` and `engined --doctor` is green only from a fresh shell
- Docker's BuildKit (`docker-buildx`, or `docker-buildx-plugin` from Docker's own repository): kokoro, chatterbox and comfy build with `--build-context`, which the legacy builder rejects
- git and rsync (install syncs `engines/` with `rsync --delete`), and `jq` for the commands below that pipe through it
- [Bun](https://bun.sh) 1.4 on `PATH` (or `ENGINED_BUNX` set)
- `secret-tool` (libsecret) for any engine that needs a key
- `bwrap` (bubblewrap) and `pasta` (passt) for the claude, cursor and opencode engines: every agent CLI runs inside that sandbox, and a call refuses without them

On Fedora, a minimal install needs: `sudo dnf install git rsync jq libsecret bubblewrap passt moby-engine docker-buildx`, then
`sudo systemctl enable --now docker` and Bun from `curl -fsSL https://bun.sh/install | bash` (open a new shell so `bun` is on `PATH`).

- For GPU engines, the shipped images target AMD Strix Halo / gfx1151, ROCm 7.2+. Other hardware works by pointing an engine at your own image: one `spec_dir = "..."` line on its `[[engine]]` in `config.toml`, naming a spec whose `image` suits your GPU or CPU. See [docs/configuration.md](docs/configuration.md) and [docs/engines.md](docs/engines.md).

Operator environment (the `--user` unit sets the first two):

| Variable                                             | What it does                                                                                                                                                                                            |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ENGINED_BUNX`                                       | Absolute `bunx`. Unset, the `bunx` beside a release binary is used, else `bunx` on `PATH`; missing all is fatal at start                                                                                |
| `ENGINED_INSTALL_DIR`                                | Directory holding `main.js` and `engines/`. Unset, the directory of a release binary that holds `engines/` (beside it, or `../lib/engined`), else `$XDG_DATA_HOME/engined`. A relative value is ignored |
| `ENGINED_BWRAP`                                      | Absolute `bwrap` for every agentic sandbox. Unset uses `PATH`. An agentic call with none found is refused                                                                                               |
| `XDG_CONFIG_HOME`, `XDG_DATA_HOME`, `XDG_STATE_HOME` | Config (`…/engined/config.toml`), install/models sibling, and writable state. Relative values are ignored                                                                                               |
| `ANTHROPIC_API_KEY`, `CLAUDE_CONFIG_DIR`             | Claude model discovery: the API key, else the Claude CLI login under `CLAUDE_CONFIG_DIR` or `~/.claude`                                                                                                 |
| `ENGINED_LOCAL`                                      | Set to `1` to run `bun run test:local` against real containers                                                                                                                                          |

## Install

```sh
brew install rethunk-tech/tap/engined
```

brew cannot write to your home, so it prints the commands that link its
services into `~/.config/systemd/user` and start them; `brew info engined`
shows them again.

On Fedora or Debian, from the release page (use `arm64`/`aarch64` on ARM):

```sh
sudo dnf install ./engined-<v>-1.x86_64.rpm
sudo apt install ./engined_<v>_amd64.deb
```

On Arch, from the AUR:

```sh
paru -S engined       # built from the release tag
paru -S engined-git   # built from main
```

The package installs to `/usr/lib/engined` and ships the units in
`/usr/lib/systemd/user`; enable them per user, as the install message says:

```sh
systemctl --user enable --now engined.service engined-configsvc.service engined-probe.timer
engined --configsvc-url   # open this address in a browser
```

User services stop when you log out. On a box nobody stays logged in to, keep
them running with `sudo loginctl enable-linger $USER`.

A Cursor client pointed at the door reaches it only through TLS. To serve one, also run
`systemctl --user enable --now engined-tls.service` (it needs Docker); a clone's
install enables it on its own.

Without a package or Homebrew, unpack `engined-linux-amd64.tar.gz` (or `-arm64`) from the release page into a
folder of its own with no spaces in its path, then run `<folder>/engined install`. It writes the archive's units to
`~/.config/systemd/user` pointing at that folder, enables them and starts them. To update, unpack a newer archive
over the same folder and run `engined install` again. `engined uninstall` disables and removes the units it wrote
and leaves the folder and your config. It refuses a unit it did not write, and a machine where a package already
installs engined.

Everything below about `install.sh` is for a clone.

Anywhere else, from a clone:

```sh
git clone https://github.com/Rethunk-Tech/engined.git
cd engined
bash scripts/install.sh
```

Install runs from a git checkout: the build stamps the commit it came from.
Every `engines/*/spec.toml` names a `*:local` image, so there is nothing to
pull from a registry and install never builds one for you. The first request
to an engine whose image is missing fails with the `docker build` line to
run; [docs/engines.md](docs/engines.md) says what each image needs.

Builds a bundle, syncs `engines/` into `~/.local/share/engined/`
(`$XDG_DATA_HOME/engined/` when set), creates `~/.config/engined/` so a
following `cp` has somewhere to land, and renders the `systemd --user` units.
It restarts `engined` only when `config.toml` is already there; without one the
daemon would start and answer 503 until a config is written and reloaded. Running the script again **is** the update — nothing
over HTTP writes to the install directory.

Install also enables `engined-configsvc.service` (the config UI, below); it
starts when `config.toml` is missing or invalid, and exits at once only when a
valid config does not set `[configsvc] enable = true`.

When Docker is on `PATH`, install also enables `engined-tls.service`: a
`engined-tls` container running `deploy/Caddyfile.cursor` so the Cursor door
can speak TLS. See [docs/security-model.md § Anyone who reaches the door](docs/security-model.md#anyone-who-reaches-the-door-has-all-of-it).

Completions (bash, zsh, fish) and a man page are
`engined-completions-man.tar.gz`:

```bash
curl -fsSLO https://github.com/Rethunk-Tech/engined/releases/latest/download/engined-completions-man.tar.gz
curl -fsSLO https://github.com/Rethunk-Tech/engined/releases/latest/download/engined-completions-man.tar.gz.sha256
sha256sum -c engined-completions-man.tar.gz.sha256
mkdir -p /tmp/engined-assets
tar -xzf engined-completions-man.tar.gz -C /tmp/engined-assets
```

```bash
install -Dm644 /tmp/engined-assets/engined.bash ~/.local/share/bash-completion/completions/engined
```

```zsh
install -Dm644 /tmp/engined-assets/_engined ~/.local/share/zsh/site-functions/_engined
```

That directory is not on zsh's default `fpath`; add this line to `~/.zshrc`
before `compinit` (`scripts/install.sh` prints it when needed, and packaged
installs under `/usr/share/zsh/site-functions` need nothing):

```zsh
fpath+=(~/.local/share/zsh/site-functions)
```

```fish
install -Dm644 /tmp/engined-assets/engined.fish ~/.config/fish/completions/engined.fish
```

A clone install puts no `engined` on `PATH`; the commands under Operate run the installed bundle, so
`alias engined='bun ~/.local/share/engined/main.js'` (packages ship the real command). It does write the bash, zsh and fish
completions and the man page under `~/.local/share` and `~/.config/fish`, so the tarball steps above are for hosts without a clone.

**Never run it under `sudo`.** Root-owned outputs break later user-level builds.

The sync uses `rsync --delete`; the model tree is a sibling of the install
directory — [docs/configuration.md § Paths](docs/configuration.md).

## Configure

With no `config.toml`, the config UI's first start writes one that enables the
`claude` and `cursor` CLIs it finds on this account (each logged in as you,
pinned at the version installed) and keeps the config UI on. Nothing found
means no file, and the UI's Starter page proposes one. If cursor is installed
but this account is not signed in to it, paste a Cursor API key into the box on
the cursor engine's card and save; engined signs cursor in with it. To write
the config by hand:

```sh
mkdir -p ~/.config/engined
cp /usr/share/engined/config.example.toml ~/.config/engined/config.toml  # from a clone: config.example.toml
$EDITOR ~/.config/engined/config.toml
systemctl --user restart engined.service
```

Edit the config before the first start: the example names model files you do
not have, and a route naming a file that is not on disk refuses to parse, so a
verbatim copy does not load. Delete the routes you cannot serve, or start from
the minimal piper config below, or use the config UI instead.
Name engines you have images for and GGUFs on disk. A missing file or spec
fails at parse. Secrets go in the keyring, not the config:

```sh
secret-tool store --label='engined elevenlabs-api/scribe' service engined name elevenlabs-api username scribe
```

Opt a local llama chat route into fill-in-the-middle, or give a text-only
chat route an image-attach path through a vision route on the same box —
both are per route, both shown on the `ornith` route in
[config.example.toml](config.example.toml):

```toml
[[route]]
engine        = "llama"
upstream      = "local"
model         = "ornith"
role          = "chat"
fim           = true                 # answers POST /openai/v1/completions alongside chat
vision_bridge = "@/llama/vision"     # must resolve to a served role = "vision" route
```

Full schema: [docs/configuration.md](docs/configuration.md).

The smallest config that proves the install on a machine with no GPU is the CPU `piper` voice (no model files; the first
`engines` call prints its `docker build` line, run it once):

```toml
listen_port = 29200
[[upstream]]
id = "local"
egress = "none"
[[engine]]
id = "piper"
[[route]]
engine = "piper"
upstream = "local"
```

```sh
curl -s localhost:29200/openai/v1/audio/speech -H 'content-type: application/json' \
  -d '{"model":"@/piper/local","input":"The quick brown fox."}' -o t.wav
```

## Verify

```sh
curl -s localhost:29200/engined/v1/engines | jq '.engines[] | {id, state, fix}'
```

Every engine should be `installed`, `running`, or `unavailable` **with a `fix`**
naming the literal command to resolve it. Then list what you can call (the
config UI's Address book shows the same) and send one real request to a name
from that list:

```sh
curl -s localhost:29200/openai/v1/models | jq -r '.data[].id'
curl -s localhost:29200/openai/v1/chat/completions \
  -H 'content-type: application/json' \
  -d '{"model":"@/claude/sonnet-5","workdir":"'"$HOME"'","messages":[{"role":"user","content":"say OK"}]}'
```

A claude, cursor or opencode name needs `workdir`: a directory the agent may
read, under your home or `/tmp` (the service cannot see `/var/tmp`). A local model needs none.

The first call to a stopped engine starts its container and waits for readiness.

## Operate

```sh
curl -s localhost:29200/engined/v1/engines | jq     # state and fix for unavailable
journalctl --user -u engined -f             # one JSON line per call
systemctl --user reload engined             # re-read config.toml
systemctl --user restart engined            # full restart
engined --help                              # every mode below; does not start the door
engined --version                           # tool version
engined --doctor [--json]                   # host checks, one line each with its fix
engined --probe [--json]                    # call the already-serving door; never bind a second one
engined --engines --json                    # print GET /engined/v1/engines ( --json is required; no text listing)
engined --prune-config CONFIG --out OUTPUT  # drop duplicate/retired discovery routes; never writes in place
engined --configsvc                         # config web UI (the engined-configsvc unit)
engined --configsvc-url                     # URL the config UI logged at its last start
engined --hash-password                     # one line on stdin -> argon2id hash for [configsvc] password_hash
engined --caddyfile TEMPLATE OUT            # render the TLS-bridge Caddyfile (the engined-tls unit runs it)
```

For a quick per-day, per-route total without folding journald yourself:

```sh
curl -s 'localhost:29200/engined/v1/usage?days=7' | jq
```

What a paid upstream has cost in finer detail is those same lines. Each
attempt carries the `usage` the engine reported, so a month is a sum rather
than a provider dashboard:

```sh
journalctl --user -u engined --since '30 days ago' -o cat \
  | jq -s '[.[].attempts[] | select(.upstream_used=="openrouter")]
           | {calls: length,
              tokens: ([.[].usage.total_tokens // 0] | add),
              unknown: ([.[] | select(.usage == null)] | length)}'
```

`unknown` is the count the sum cannot see: a streamed reply and an agentic
hop each report no usage, and counting them as zero would understate the
month. [docs/http-api.md § What a call cost](docs/http-api.md#what-a-call-cost)
says which absence is which.

`POST /engined/v1/engines/<id>/obtain` fetches an engine's missing model files.

|                     |                                                                                                                                        |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| Commands            | the spec's `[[artifact]]` obtain commands (the ones its `fix` field names) for artifacts not on disk yet, in order                     |
| `route_file = true` | a weights file a route picks with `filename`; fetched, and required at start, only while an enabled route names it                     |
| `route_file_env`    | a spec's `route_file_env = "NAME"` makes a start set that env var to `/models/<filename>` (piper's `PIPER_VOICE_PATH`)                 |
| Optional volume     | a `[[volume]]` marked `optional = true` is dropped when its `{models_dir}` placeholder has no value                                    |
| SSE                 | `step` (`{step, command}`), `line` (`{step, stream, line}`), final `exit` (`{exitCode, steps}`; `steps` is 0 when nothing was missing) |
| Stop                | first failing command; kills the command and its children if the client disconnects                                                    |
| 404                 | engine whose spec declares no artifacts                                                                                                |
| 409                 | while one obtain is running                                                                                                            |

### The config UI

A browser editor for `config.toml`, run by its own unit (`engined-configsvc`, `main.js --configsvc`). It is
the only writer of the file, it never starts or stops an engine, and it reloads engined only by the signals
in the table below when you ask.

**Open it.** `engined --configsvc-url` prints the URL the unit last logged (the same line is in
`journalctl --user -u engined-configsvc`). The URL carries a token minted at every start, valid until the unit restarts;
the page trades it for a session cookie and drops it from the address bar. The unit listens on
`127.0.0.1:29202`.

**Enable or disable it.** It runs when `[configsvc] enable = true`. A valid config without that exits the unit
with status 0; a missing or broken config still starts it, so the file can be repaired through it.
`install.sh` enables the unit either way and prints `engined --configsvc-url` on a box with no config.

**Password mode.** Set `[configsvc] password_hash` to the output of `engined --hash-password` (it reads one line
from stdin) and the page asks for that password instead of a token. Five wrong tries a minute lock a client
out, and a session ends after 12 hours idle.

**From another machine.** Set `[configsvc] host` to the name or address clients dial and restart
`engined-tls`: the UI stays on loopback and Caddy serves `https://<host>:29444` in front of it, and the logged
URL is that one. Use `password_hash` there. Saving a config is root-equivalent (a `spec_dir` runs as root
through docker); [docs/security-model.md](docs/security-model.md) has the reasoning.

What each view does:

| View          | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Starter       | While `config.toml` is absent, empty, or still as first start wrote it. Reads the host checks, the shipped engines (`engines/*/spec.toml`) and the weights already in each engine's default directory, lets you tick what to run and which files to serve, and fills the pending text with the result as a diff.                                                                                                                                                                                                                                                                                                                                                         |
| Overview      | Where the file is, its hash, and the pending diff.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| Engines       | One card per engine: live state, disable, rename (a spec-keyed engine id is refused, with the reason), a delete guard listing what still points at it and its 7-day calls, container logs and resources, the read-only `spec.toml`, Obtain when the spec has artifacts. Its routes sit under it: a form that shows only the fields the engine kind allows, offers the upstreams the engine can use, suggests models and weight files (GGUF quantisation and context, with a warning when `ctx-size` exceeds it), checks each `args` entry as you type, shows the resolved upstream, capabilities and args, and has a Test button that sends one token through the route. |
| Upstreams     | `base_url`, egress, wire, headers and the keyring reference. Present or missing is shown, the store form writes the value to the desktop keyring and never shows it again, a catalog fetch, the routes that use the upstream, and this month's reported spend against `monthly_cap_usd`.                                                                                                                                                                                                                                                                                                                                                                                 |
| Models        | The `[[model]]` capability rows and the routes that inherit them.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Chains        | Hops in order. Add hops… opens a dialog to filter addresses and add several at once; Select all visible ticks the ones on screen. Hops already on the chain are not offered, and neither is the chain itself. Other chains are listed as `@/<id>`, and choosing one inserts that chain's hops. A chain hop lists the addresses it inserts. The same dialog is on the Add wizard's chain path. A hop whose routes are all disabled, or a hop onto a disabled chain, is flagged as dropped. Hops can be reordered by drag or by the arrow buttons.                                                                                                                         |
| Address book  | Every `@/...` address a consumer can use, with a copy button and 7-day calls.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Usage         | Calls, failures and reported cost per route over 7 days.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Settings      | The door's ports and timeouts, and `[configsvc]`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Review & save | The diff against the file on disk, then Save.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| History       | The kept files (newest 20): diff one against the current file, or restore it.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Host checks   | The `--doctor` report with the fix beside each failure. An agent whose engines are all disabled is skipped, as is bubblewrap when all are. A failure marks the sidebar link with a red exclamation.                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Raw TOML      | The pending text in an editor with TOML highlighting. Every change is validated the way engined loads it after a 300 ms pause; errors are marked at their line and column and listed under the editor. `config.d/` fragments are shown read-only.                                                                                                                                                                                                                                                                                                                                                                                                                        |
| About         | The engined version this UI was built with, and the door's commit and contract when the door answers.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |

Every form change edits the pending text through the same comment-preserving editor, so comments and layout
survive; nothing is written until Save. Any entry can be copied as TOML, and a pasted `[[table]]` snippet is
added only if the merged config validates.

**Saving.**

|                |                                                                                                                                                                                 |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Hash           | Save writes with the hash the page read; if the file changed meanwhile you see that change and choose between reloading from disk and saving yours over it                      |
| `enable`       | a save without a `[configsvc] enable` value writes `enable = true` (untick it on Settings to turn the UI off)                                                                   |
| Result         | lists the engines whose container changes and restarts on its next start                                                                                                        |
| Reload         | choose a hot reload (`HUP`) or a hard one (`USR1`, preselected when a port moved); see [Signals](#signals-to-the-unit) below; may name a route to test afterwards               |
| Wait           | up to about 10 seconds for engined to report the saved config                                                                                                                   |
| Keep or Revert | asked if it does not report, reports a `config_error`, or the route test fails; no answer keeps the change; Revert restores the file the save replaced and reloads the same way |

`GET /engined/v1/engines` is the runtime operator surface — no `/v1/health`. The config UI above edits config; it adds nothing the door answers.

### Signals to the unit

`systemctl --user kill -s <SIG> engined.service`; `reload` sends HUP. The config UI's reload buttons send the first two:

| Signal | Reload | Keeps                                                                             | Applies                                                                                                    |
| ------ | ------ | --------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `HUP`  | hot    | running containers, both ports                                                    | everything except `listen_port` and `cursor_port`; a changed port is refused and `config_error` names USR1 |
| `USR1` | hard   | nothing: stops every container this process started, answers pending requests 503 | the whole config, including a moved `listen_port` or `cursor_port`                                         |
| `TERM` | exit   | nothing                                                                           | stops every container, then exits                                                                          |

Either reload also loads a config the daemon was waiting on.

`systemctl --user reload` re-reads `config.toml` and `config.d/`; in-flight
requests finish on the old engine list. A config the parser or the engine
registry rejects is not applied at all: the old one keeps serving and
`config_error` on `GET /engined/v1/engines` says why. The same response's
`config_sha256` identifies the text the running config came from, and
`config_error_sha256` the text of the failed attempt (recipe: `src/responses.ts`).
An accepted reload tears
down engines it no longer names (container, llama router, preset file) and
clears the synthesized-speech cache. A running container keeps its old shape
until next start (idle-stop or `POST /engined/v1/start`) — llama-server reads
presets INI once at startup. See [docs/configuration.md](docs/configuration.md).

An engine still running under a replaced config
generation reports a `superseded` field carrying the literal call that brings
it forward, and the door never acts on it by itself — restarting an engine
would reload whatever it had resident, up to ~35 GiB for llama, over an edit
that may not have named it.

```sh
curl -s localhost:29200/engined/v1/engines | jq '.engines[] | select(.superseded) | {id, superseded}'
```

`install.sh` also enables `engined-probe.timer`, which runs weekly and
re-checks the things a response cannot tell you itself: vision fidelity (see
[docs/engines.md](docs/engines.md#vision-fidelity-llama-vulkan)), that a
reranker still ranks the right document first, and that a transcription route
which has not declared `translate` still refuses to. Run it now:

```sh
systemctl --user start engined-probe.service
journalctl --user -u engined-probe -n 20
```

| Check            | Pass                                                                                                       | Fail                                                                                           |
| ---------------- | ---------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| Vision           | a two-colour image through every vision address the model menu lists; the reply names both halves in order | a configured vision route that is unavailable (the run asked it nothing; a skip is not a pass) |
| Rerank           | one answering document among three, ranked first                                                           | that document is not ranked first                                                              |
| Translate refuse | every transcription route that did not declare `translate` refuses                                         | any such route answers                                                                         |
| None configured  | one line saying so and a clean exit                                                                        | —                                                                                              |

That clean exit proves nothing about vision fidelity. A green vision line proves the synthetic image only — see
[docs/engines.md](docs/engines.md#vision-fidelity-llama-vulkan) for what it
does not cover, and re-check a consumer's real images before trusting the role.

An engine stops after `idle_stop_seconds` with no leases. Warm deliberately:

```sh
curl -s -X POST localhost:29200/engined/v1/start -H 'content-type: application/json' \
  -d '{"model":"@/llama/ornith"}' | jq
```

## Troubleshoot

| Symptom                                                | Cause                                                                                                                              |
| ------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------- |
| `ECONNREFUSED` on 29200                                | unit not running — `systemctl --user status engined`                                                                               |
| exit 78 at startup                                     | port already bound; the error names it                                                                                             |
| every route answers 503                                | no valid config loaded; `config_error` on `GET /engined/v1/engines` says why. Fix the file, then `systemctl --user reload engined` |
| engine stuck `unavailable`                             | read its `fix` field and run that command                                                                                          |
| a 400 saying `unknown model`                           | bare model or engine id — every address needs `@/`, e.g. `@/<engine>/<model>`                                                      |
| a 400 listing qualified upstream forms                 | `@/<engine>/<model>` names a model two upstreams share on that engine — use `@/<engine>/<upstream>/<model>`                        |
| config change had no effect on a running engine        | takes effect at the engine's next start — the engine's `superseded` field names the call that brings it forward now                |
| an agentic engine refuses to serve                     | `agent_version` bumped; re-prove the read-only floor (cursor: `--mode ask`)                                                        |
| an agentic engine refuses to serve                     | no `bwrap` on the box — the `fix` field says which                                                                                 |
| `engined-probe` failed with "reports no `vision` kind" | the running daemon predates the probe — re-run `scripts/install.sh`                                                                |
| `engined-probe` failed naming a reply                  | the vision role described the image wrongly — [docs/engines.md](docs/engines.md#vision-fidelity-llama-vulkan)                      |

## Uninstall

From the AUR: `systemctl --user disable --now engined engined-probe.timer
engined-tls.service engined-configsvc.service`, then `pacman -Rns engined` (or `engined-git`).

From a clone:

```sh
systemctl --user disable --now engined engined-probe.timer engined-tls.service engined-configsvc.service
rm ~/.config/systemd/user/engined.service ~/.config/systemd/user/engined-probe.* ~/.config/systemd/user/engined-tls.service ~/.config/systemd/user/engined-configsvc.service
systemctl --user daemon-reload
rm -rf ~/.local/share/engined
docker rm -f engined-tls
```

Stop and remove any remaining `engined-*` containers. Config
(`~/.config/engined/`) and the model tree (`~/.local/share/engined-models/`)
are not touched.

## Development

`bun test src` is the CI tier. `bun run test:local` needs real containers and
enough free memory for the suite's engine (the unit may stay up) — see [AGENTS.md](AGENTS.md).

## Windows

Chat engines by default: OpenAI-compatible upstreams and their keys. Local-model engines (llama, comfy, whisper, ...) need Docker and report `unavailable`. The agent engines (claude, cursor, opencode) are refused with "agent engines are unavailable on Windows", since engined never runs an agent CLI unsandboxed.

Experimental, untested on real Windows: `windows_sandbox = "appcontainer"` in `config.toml` (the Starter offers it) runs the agent CLIs in a Windows AppContainer (`src/appcontainer.ts`). Each launch creates its own container profile (`engined.<agent>.<id>`) holding only the `internetClient` capability, grants its SID modify rights on the workdir, the launch home and the bunx cache and read rights on the executable's directory and the rendered MCP file (via `icacls`, revoked afterwards), and runs the child in a kill-on-close Job object, so cancel and timeout end the whole tree. `engined.exe --doctor` reports whether a profile can be created. Containers use eight fixed names per agent (`engined.<agent>.0` to `.7`), since a loopback exemption belongs to a container SID, which derives from the name. An AppContainer cannot reach `127.0.0.1` without that exemption, so `engined install` runs one elevated step (`engined --loopback add`, behind a UAC prompt) that exempts every slot, and `engined uninstall` removes it. If the prompt is declined the install still succeeds, an agent redirected to engined's own door fails with a message naming `engined install`, and `engined.exe --doctor` reports the exemption state; an agent talking to its vendor's API needs none. The agent version check, `--doctor` and the agentic probes run in the same container as a request (the opencode mount-table probe has no AppContainer form and fails). cursor is found under `%LOCALAPPDATA%\cursor-agent`; its Windows credential file and opencode's install path and credentials are unconfirmed, so set `CURSOR_API_KEY` for cursor (claude's `.claude\.credentials.json` is copied into the launch home like on Linux).

Run `engined-windows-amd64-setup.exe` from the release page. It installs for your account only, with no administrator, under `%LOCALAPPDATA%\Programs\engined`; starts engined now and at every logon; and adds **engined settings** to the Start menu, which opens the config UI in your browser (keep its window open while you use it). Windows asks once for administrator rights, for the loopback exemption above; declining still leaves engined running. Remove it from Settings → Apps; your config and state stay. `/S` installs silently.

Without the installer:

1. Unzip `engined-windows-amd64.zip` from the release page somewhere permanent (for example `%LOCALAPPDATA%\engined`).
2. `engined.exe install` registers a per-user Task Scheduler task that starts the door at logon (no administrator, no service) and starts it now; `engined.exe uninstall` removes it.
3. `engined.exe --configsvc --open` opens the config UI, whose Starter writes a first config; or copy `config.example.toml` to `%APPDATA%\engined\config.toml` and edit it.

The door listens on `127.0.0.1:29200` only. Keys live in Windows Credential Manager (store them from the config UI, `engined.exe --configsvc --open`). Config is `%APPDATA%\engined\config.toml`; data and state are under `%LOCALAPPDATA%\engined`. Windows has no reload signal, so engined watches the config file and reloads on save (a port change still needs the task restarted: `schtasks /end /tn engined`, then `schtasks /run /tn engined`). `engined.exe --doctor` checks the port and config.
