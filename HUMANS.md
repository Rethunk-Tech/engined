# Running engined

Install, configure, operate and remove engined. Reference is under [`docs/`](docs/).

## Prerequisites

- Linux with `systemd --user`, or Windows 10/11 x64 for chat engines only ([Windows](#windows)). There is no macOS build.
- Docker running, with your user in the `docker` group. After `sudo usermod -aG docker $USER`, log out and back in (or `sudo systemctl restart user@$(id -u)`); until the user manager restarts, engines read `unavailable`
- Docker BuildKit (`docker-buildx`, or `docker-buildx-plugin`): kokoro, chatterbox and comfy build with `--build-context`
- git, rsync (install syncs `engines/` with `rsync --delete`), and `jq` for the commands below
- [Bun](https://bun.sh) 1.4 on `PATH` (or `ENGINED_BUNX` set)
- `secret-tool` (libsecret) for any engine that needs a key
- `bwrap` (bubblewrap) and `pasta` (passt) for the claude, cursor and opencode engines; a call refuses without them
- GPU engines: the shipped images target AMD Strix Halo (gfx1151, ROCm 7.2+ driver). For other hardware, point an engine at your own spec with `spec_dir` ([docs/configuration.md](docs/configuration.md), [docs/engines.md](docs/engines.md)).

On Fedora: `sudo dnf install git rsync jq libsecret bubblewrap passt moby-engine docker-buildx`, then
`sudo systemctl enable --now docker` and Bun from `curl -fsSL https://bun.sh/install | bash`.

Operator environment (the `--user` unit sets the first two):

| Variable                                             | What it does                                                                                                   |
| ---------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `ENGINED_BUNX`                                       | Absolute `bunx`. Unset: the one beside a release binary, else `PATH`; none is fatal at start                   |
| `ENGINED_INSTALL_DIR`                                | Directory holding `main.js` and `engines/`. Unset: a release binary's directory, else `$XDG_DATA_HOME/engined` |
| `ENGINED_BWRAP`                                      | Absolute `bwrap` for every agentic sandbox. Unset uses `PATH`                                                  |
| `XDG_CONFIG_HOME`, `XDG_DATA_HOME`, `XDG_STATE_HOME` | Config (`…/engined/config.toml`), install and models, and state. Relative values are ignored                   |
| `ANTHROPIC_API_KEY`, `CLAUDE_CONFIG_DIR`             | Claude model discovery: the key, else the Claude CLI login under `CLAUDE_CONFIG_DIR` or `~/.claude`            |
| `ENGINED_LOCAL`                                      | `1` runs `bun run test:local` against real containers                                                          |

## Install

```sh
brew install rethunk-tech/tap/engined
```

brew cannot write to your home, so it prints the commands that link its
services into `~/.config/systemd/user` and start them; `brew info engined`
shows them again.

Any distribution, without Homebrew: unpack `engined-linux-amd64.tar.gz` (or `-arm64`)
from the release page into a folder of its own with no spaces in its path, then run
`<folder>/engined install`. It writes the archive's units to `~/.config/systemd/user`
pointing at that folder, enables and starts them. To update, unpack a newer archive over
the folder and run `engined install` again. `engined uninstall` removes the units it
wrote, keeps the folder and your config, and refuses units it did not write.

Arch, from the AUR:

```sh
paru -S engined       # built from the release tag
paru -S engined-git   # built from main
```

It installs to `/usr/lib/engined` and ships the units in `/usr/lib/systemd/user`;
enable them per user:

```sh
systemctl --user enable --now engined.service engined-configsvc.service engined-probe.timer
engined --configsvc-url   # open this address in a browser
```

User services stop at logout. On a box nobody stays logged in to, run
`sudo loginctl enable-linger $USER`.

A Cursor client reaches the door only through TLS. Also run
`systemctl --user enable --now engined-tls.service` (needs Docker); a clone's
install enables it when Docker is on `PATH`. It runs an `engined-tls` container
with `deploy/Caddyfile.cursor`; see [docs/security-model.md § Anyone who reaches the door](docs/security-model.md#anyone-who-reaches-the-door-has-all-of-it).

From a clone:

```sh
git clone https://github.com/Rethunk-Tech/engined.git
cd engined
bash scripts/install.sh
```

The script builds a bundle stamped with the commit, syncs `engines/` into
`~/.local/share/engined/` (`$XDG_DATA_HOME/engined/` when set), creates
`~/.config/engined/`, and renders and enables the `systemd --user` units,
including `engined-configsvc.service` (the config UI). It restarts `engined`
only when `config.toml` exists. Running it again **is** the update. **Never run
it under `sudo`**: root-owned outputs break later user-level builds.

Every `engines/*/spec.toml` names a `*:local` image and install builds none. The
first request to an engine whose image is missing fails with the `docker build`
line to run ([docs/engines.md](docs/engines.md)). The model tree is a sibling of
the install directory ([docs/configuration.md § Paths](docs/configuration.md)).

Completions (bash, zsh, fish) and a man page ship as `engined-completions-man.tar.gz`
(a clone install writes them itself):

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
fpath+=(~/.local/share/zsh/site-functions)   # in ~/.zshrc, before compinit
```

```fish
install -Dm644 /tmp/engined-assets/engined.fish ~/.config/fish/completions/engined.fish
```

A clone install puts no `engined` on `PATH`: use
`alias engined='bun ~/.local/share/engined/main.js'` for the Operate commands.

## Configure

With no `config.toml`, the config UI's first start writes one enabling the
`claude` and `cursor` CLIs it finds on this account and keeps the UI on. Nothing
found means no file; the Starter page proposes one. If cursor is not signed in,
paste a Cursor API key into the cursor engine's card and save. By hand:

```sh
mkdir -p ~/.config/engined
cp /usr/share/engined/config.example.toml ~/.config/engined/config.toml  # AUR; elsewhere: the repo's config.example.toml
$EDITOR ~/.config/engined/config.toml
systemctl --user restart engined.service
```

Edit it before the first start: a route naming a missing file or spec refuses to
parse, so a verbatim copy does not load. Delete the routes you cannot serve,
start from the piper config below, or use the config UI. Secrets go in the
keyring, not the config:

```sh
secret-tool store --label='engined elevenlabs-api/scribe' service engined name elevenlabs-api username scribe
```

Schema: [docs/configuration.md](docs/configuration.md). For `fim` and
`vision_bridge` routes, see `ornith` in [config.example.toml](config.example.toml).

The smallest config for a machine with no GPU is the CPU `piper` voice (no model files; run the `docker build` line the first `engines` call prints):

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
naming the command to run. Then list what you can call and send one real request:

```sh
curl -s localhost:29200/openai/v1/models | jq -r '.data[].id'
curl -s localhost:29200/openai/v1/chat/completions \
  -H 'content-type: application/json' \
  -d '{"model":"@/claude/sonnet-5","workdir":"'"$HOME"'","messages":[{"role":"user","content":"say OK"}]}'
```

A claude, cursor or opencode name needs `workdir`: a directory the agent may read, under your home or `/tmp` (the service cannot see `/var/tmp`). A local model needs none. The first call to a stopped engine starts its container and waits for readiness.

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

Per-day, per-route totals:

```sh
curl -s 'localhost:29200/engined/v1/usage?days=7' | jq
```

Each journal attempt carries the `usage` the engine reported, so a paid
upstream's month is a sum:

```sh
journalctl --user -u engined --since '30 days ago' -o cat \
  | jq -s '[.[].attempts[] | select(.upstream_used=="openrouter")]
           | {calls: length,
              tokens: ([.[].usage.total_tokens // 0] | add),
              unknown: ([.[] | select(.usage == null)] | length)}'
```

`unknown` counts what the sum cannot see (streamed replies, agentic hops);
[docs/http-api.md § What a call cost](docs/http-api.md#what-a-call-cost) says which is which.

`POST /engined/v1/engines/<id>/obtain` fetches an engine's missing model files
by running the spec's `[[artifact]]` commands (the ones its `fix` names) in
order, streaming SSE. It stops at the first failure; see
[docs/http-api.md](docs/http-api.md) for the routes and statuses.

An engine stops after `idle_stop_seconds` with no leases. Warm deliberately:

```sh
curl -s -X POST localhost:29200/engined/v1/start -H 'content-type: application/json' \
  -d '{"model":"@/llama/ornith"}' | jq
```

### The config UI

A browser editor for `config.toml`, run by `engined-configsvc` (`main.js --configsvc`). It is
the only writer of the file and never starts or stops an engine. Views and their
fields are self-describing; the points below are what you act on.

- **Open it.** `engined --configsvc-url` prints the URL the unit last logged (also in
  `journalctl --user -u engined-configsvc`). The URL carries a token minted at every
  start; the page trades it for a session cookie. The unit listens on `127.0.0.1:29202`.
- **Enable or disable.** It runs when `[configsvc] enable = true`. A valid config
  without that exits the unit with status 0; a missing or broken config still starts it,
  so the file can be repaired through it. A save without an `enable` value writes `enable = true`.
- **Password mode.** Set `[configsvc] password_hash` to the output of `engined --hash-password`
  and the page asks for that password instead of a token. Five wrong tries a minute lock a
  client out; a session ends after 12 hours idle.
- **From another machine.** Set `[configsvc] host` to the name or address clients dial and
  restart `engined-tls`: Caddy serves `https://<host>:29444` in front of the loopback UI. Use
  `password_hash` there. Saving a config is root-equivalent (a `spec_dir` runs as root through
  docker); see [docs/security-model.md](docs/security-model.md).
- **Saving.** Save writes against the hash the page read; if the file changed meanwhile you
  choose between reloading and overwriting. You then choose a hot reload (`HUP`) or a hard one
  (`USR1`, preselected when a port moved), optionally with a route to test. It waits about 10
  seconds for engined to report the config; on no report, a `config_error` or a failed route
  test it asks Keep or Revert (no answer keeps). Every form change edits the pending text with
  comments preserved; nothing is written until Save. Kept files (newest 20) are in History.

### Signals to the unit

`systemctl --user kill -s <SIG> engined.service`; `reload` sends HUP.

| Signal | Reload | Keeps                                                | Applies                                                            |
| ------ | ------ | ---------------------------------------------------- | ------------------------------------------------------------------ |
| `HUP`  | hot    | running containers, both ports                       | all but `listen_port` and `cursor_port` (a changed one is refused) |
| `USR1` | hard   | nothing: stops every container, pending requests 503 | the whole config, including a moved `listen_port` or `cursor_port` |
| `TERM` | exit   | nothing                                              | stops every container, then exits                                  |

Either reload also loads a config the daemon was waiting on. It re-reads
`config.toml` and `config.d/`; in-flight requests finish on the old engine list.
A config the parser rejects is not applied: the old one keeps serving and
`config_error` on `GET /engined/v1/engines` says why (`config_sha256` and
`config_error_sha256` identify the texts; recipe in `src/responses.ts`). A running
container keeps its old shape until its next start (idle-stop or
`POST /engined/v1/start`). Such an engine reports `superseded`, the call that
brings it forward; the door never acts on it, since a restart reloads whatever was
resident (up to ~35 GiB for llama).

```sh
curl -s localhost:29200/engined/v1/engines | jq '.engines[] | select(.superseded) | {id, superseded}'
```

`engined-probe.timer` runs weekly and re-checks what a response cannot tell you:
vision fidelity, that a reranker ranks the right document first, and that a
transcription route without `translate` still refuses it. Run it now:

```sh
systemctl --user start engined-probe.service
journalctl --user -u engined-probe -n 20
```

A clean exit with none configured proves nothing. A green vision line proves the
synthetic image only: [docs/engines.md](docs/engines.md#vision-fidelity-llama-vulkan)
says what it does not cover; re-check a consumer's real images before trusting the role.

## Troubleshoot

| Symptom                                                | Cause                                                                                                        |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------ |
| `ECONNREFUSED` on 29200                                | unit not running: `systemctl --user status engined`                                                          |
| exit 78 at startup                                     | port already bound; the error names it                                                                       |
| every route answers 503                                | no valid config; read `config_error`, fix the file, `systemctl --user reload engined`                        |
| engine stuck `unavailable`                             | run the command in its `fix` field                                                                           |
| a 400 saying `unknown model`                           | every address needs `@/`, e.g. `@/<engine>/<model>`                                                          |
| a 400 listing qualified upstream forms                 | two upstreams share the model: use `@/<engine>/<upstream>/<model>`                                           |
| config change had no effect on a running engine        | applies at its next start; its `superseded` field names the call that does it now                            |
| an agentic engine refuses to serve                     | `agent_version` was bumped, or `bwrap` or `pasta` is missing; the `fix` field says which                     |
| `engined-probe` failed with "reports no `vision` kind" | the running daemon predates the probe: re-run `scripts/install.sh`                                           |
| `engined-probe` failed naming a reply                  | the vision role described the image wrongly: [docs/engines.md](docs/engines.md#vision-fidelity-llama-vulkan) |

## Uninstall

AUR: `systemctl --user disable --now engined engined-probe.timer
engined-tls.service engined-configsvc.service`, then `pacman -Rns engined` (or `engined-git`).

From a clone:

```sh
systemctl --user disable --now engined engined-probe.timer engined-tls.service engined-configsvc.service
rm ~/.config/systemd/user/engined.service ~/.config/systemd/user/engined-probe.* ~/.config/systemd/user/engined-tls.service ~/.config/systemd/user/engined-configsvc.service
systemctl --user daemon-reload
rm -rf ~/.local/share/engined
docker rm -f engined-tls
```

Remove any remaining `engined-*` containers. Config (`~/.config/engined/`) and the
model tree (`~/.local/share/engined-models/`) are kept.

## Development

`bun test src` is the CI tier. `bun run test:local` needs real containers and
enough free memory for the suite's engine; see [AGENTS.md](AGENTS.md).

## Windows

Chat engines only: OpenAI-compatible upstreams and their keys. Local-model engines (llama, comfy, whisper, ...) need Docker and report `unavailable`. Agent engines (claude, cursor, opencode) are refused with "agent engines are unavailable on Windows", because engined never runs an agent CLI unsandboxed.

Experimental, untested on real Windows: `windows_sandbox = "appcontainer"` in `config.toml` (the Starter offers it) runs the agent CLIs in a Windows AppContainer (`src/appcontainer.ts`).

- Each launch creates its own container profile (`engined.<agent>.<id>`) with only the `internetClient` capability, and `icacls` grants (revoked afterwards) on the workdir, launch home, bunx cache and executable's directory. The child runs in a kill-on-close Job object.
- An AppContainer cannot reach `127.0.0.1` without a loopback exemption, which belongs to the container name's SID, so there are eight fixed names per agent (`engined.<agent>.0` to `.7`). `engined install` runs one elevated step (`engined --loopback add`, behind a UAC prompt) that exempts every slot; `engined uninstall` removes it. If declined, install still succeeds and an agent redirected to engined's own door fails with a message naming `engined install`; an agent talking to its vendor's API needs none.
- `engined.exe --doctor` reports whether a profile can be created and the exemption state. The agent version check, `--doctor` and the agentic probes run in the same container as a request (the opencode mount-table probe has no AppContainer form and fails).
- cursor is found under `%LOCALAPPDATA%\cursor-agent`. Its Windows credential file and opencode's install path and credentials are unconfirmed: set `CURSOR_API_KEY` for cursor. claude's `.claude\.credentials.json` is copied into the launch home as on Linux.

Run `engined-windows-amd64-setup.exe` from the release page. It installs for your account only, with no administrator, under `%LOCALAPPDATA%\Programs\engined`; starts engined now and at every logon; and adds **engined settings** to the Start menu, which opens the config UI (keep its window open while you use it). Windows asks once for administrator rights, for the loopback exemption; declining still leaves engined running. Remove it from Settings → Apps; config and state stay. `/S` installs silently.

Without the installer:

1. Unzip `engined-windows-amd64.zip` from the release page somewhere permanent (for example `%LOCALAPPDATA%\engined`).
2. `engined.exe install` registers a per-user Task Scheduler task that starts the door at logon (no administrator, no service) and starts it now; `engined.exe uninstall` removes it.
3. `engined.exe --configsvc --open` opens the config UI, whose Starter writes a first config; or copy `config.example.toml` to `%APPDATA%\engined\config.toml` and edit it.

The door listens on `127.0.0.1:29200` only. Keys live in Windows Credential Manager (store them from the config UI). Config is `%APPDATA%\engined\config.toml`; data and state are under `%LOCALAPPDATA%\engined`. Engined watches the config file and reloads on save; a port change needs the task restarted (`schtasks /end /tn engined`, then `schtasks /run /tn engined`). `engined.exe --doctor` checks the port and config.
