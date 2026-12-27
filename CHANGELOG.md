# Changelog

## [Unreleased]

- `engined --doctor` fails cursor when the CLI keeps its login in the OS secret store, which no sandboxed launch can read, unless `cursor_secret` is set.
- opencode launches reuse the install the version proof made instead of unpacking it into the sandbox's tmpfs each time, which had charged about 420 MiB to the agent's 2G memory cap.
- The torch engine images (kokoro, comfy, the chatterbox pair) run torch 2.16 on ROCm 10.2; the NVIDIA build is `TORCH_BACKEND=cu134` (`cu130` still works).
- The torch engine images build again: their Ubuntu base stopped shipping python3.12.
- The CPU and `cu134` torch layers install setuptools 84.2.1, fixing the advisories against 78.1.0.

## [0.7.1] - 2026-12-15

- Dependency updates only: Node and Python dependencies, CI pins and the engine container image pins.

## [0.7.0] - 2026-12-13

- The .deb and .rpm packages are no longer built. On Fedora or Debian, remove the package (`sudo dnf remove engined` / `sudo apt remove engined`), then install from `engined-linux-*.tar.gz` with `engined install`, or from Homebrew.
- Agent calls (claude, cursor, opencode) no longer fail with 502 under the systemd unit on hosts where bwrap could not mount its overlay inside pasta: the unit drops `NoNewPrivileges=` and the seccomp directives that imply it. A sandbox bwrap cannot build now says so in the 502.
- The llama image builds llama.cpp from a newer PrismML commit, which loads Qwen4 (`qwen4exp`) models, without the embedded web UI whose prebuilt assets were no longer published for the old pin, and with decode as fast as before the bump.

## [0.6.0] - 2026-12-13

- The packaged and prebuilt binaries run their subcommands (`completion`, `man`, `install`, `uninstall`); they started the door instead.
- On Linux, `engined install` / `engined uninstall` set up and remove the prebuilt archive's systemd --user units from the folder it was unpacked to; rerunning install after unpacking a newer archive is the update.
- On Windows the Starter offers to run the agent CLIs in the experimental AppContainer sandbox, and writes `windows_sandbox = "appcontainer"` when ticked; without it Windows refuses them.
- Windows has a per-user installer, `engined-windows-amd64-setup.exe`: it starts engined at logon, adds an "engined settings" Start menu entry that opens the config UI, and uninstalls from Settings → Apps.
- A second config UI started while one runs fails with "already in use" instead of silently sharing its port.
- `engined --configsvc --open` shows the config UI in a browser, or the one already running; it runs even when `[configsvc] enable` is off.
- On Windows, first start no longer enables claude and cursor (Windows refuses them without the AppContainer sandbox), the UI's Reload no longer calls `systemctl`, and `engined --configsvc-url` prints the running UI's address.
- Obtain shows a download's progress as it goes, keeps a quiet step's stream open past the door's idle timeout, and a disconnect ends the whole command instead of leaving its children holding the engine's lock.
- The `docker build` line a missing image names quotes its paths, so it runs from a folder with a space in its name.
- The Starter shows docker and GPU problems on a first-start config too, instead of pre-ticking llama and whisper on a host that cannot run them.
- `engined --doctor` fails a missing buildx only when an enabled engine (kokoro, chatterbox, comfy) builds with BuildKit.
- The Engines page's "Run it" image build no longer fails with a read-only `~/.docker` inside the door's service.
- A config saved from the Starter keeps `[configsvc] enable = true`, so the config UI starts again after a reboot.
- The Starter no longer writes a piper voice (or any tts or comfy file) as two routes, which made the config refuse to load.
- The Starter marks an agent CLI it did not find on this account and leaves it out, instead of writing an engine every call refuses.
- The Starter treats a first-start config with an engine added by hand as edited, and shows only the newest proposal when clicks overlap.
- The Starter names each blocking host check in plain words with a "To fix:" line, and labels what each weights file's role is used for.
- The package install messages and HUMANS.md say to enable `engined-tls.service` for a Cursor client pointed at the door, which a package install never enabled.
- The Claude sign-in fix names the bunx command engined itself runs claude with, since a package install has no `claude` on PATH.
- `engined --doctor` checks for docker's BuildKit, which kokoro, chatterbox and comfy need to build, and the packages recommend `docker-buildx`.
- Obtain also builds or pulls an engine's missing image, before its weights, and the Engines page has a Run it button beside a `docker build` or `docker pull` fix line.
- The upgrade message on deb, rpm and AUR runs `systemctl --user daemon-reload` before the restart, so the new unit files take effect.
- The Starter downloads a shipped engine's pinned weights (whisper's models) itself, so it no longer leaves whisper out with no way forward; a lone weights file is preselected, and llama's note says where a GGUF comes from.
- The Starter lists local engines first, marks each agent CLI as sending prompts to its vendor, and has a keep-everything-local choice; it also opens over the untouched config first start writes, so a local-only user can replace it.
- Both units create `~/.local/share/engined-models` before their sandbox is built, so a download on a fresh account is no longer refused as a read-only path; a download that throws now says why.
- The deb recommends curl, which the weights downloads use.
- `engined --doctor` still runs the docker, GPU and keyring checks a config does not need, and a skip names what would fail once a local engine or stored key is added.
- `engined --doctor` no longer asks for a Claude login when every claude route goes through an upstream that holds the key.
- Over SSH, `engined --configsvc-url` also prints the `ssh -L` line that opens the config UI from your own computer.
- `engined --doctor` fails cursor when its CLI is installed but not signed in and no `cursor_secret` signs it in, naming both ways to fix it.
- The Linux release archives ship the systemd --user units, so a Homebrew install can link and start the services; brew prints the steps.
- An engine card's fix line has a Copy button.
- The install message leads with the config UI, warns that the example config does not load until the routes naming missing model files are deleted, and says how to keep the services running after logout. An agentic request with no `workdir` now says how to add one.
- With no config yet, every door answer says to open the config UI (`engined --configsvc-url`) instead of only that the file cannot be read.
- An engine whose image check fails because docker did not answer (daemon stopped, user not yet in the docker group) says docker is not reachable and how to fix that, instead of telling the user to build an image.
- The config UI's Starter waits for the host checks and engine list before offering a proposal, and proposes claude or cursor only when that CLI was found on this account, so a quick click can no longer save an empty config or an engine that is refused.
- `engined --doctor` and the Host checks page skip docker, the GPU devices, the keyring and agent CLIs that no enabled engine needs, check `pasta` beside `bwrap`, fail claude when this account has no Claude login or API key, and give runnable fixes for docker group access and the Fedora keyring package. The Starter requires `bwrap` and `pasta` for every agent CLI.
## [0.5.0] - 2026-12-12

- The config UI's cursor engine card takes a pasted Cursor API key, stores it in the keyring and sets `cursor_secret`, so cursor works on a machine nobody can sign in at.
- `cursor_secret` names a keyring item holding a Cursor API key. With it, cursor (and Grok) launches, their read-only check and model discovery sign in with a one-hour token engined mints from the key, so a box with no interactive CLI login still serves cursor. The key itself never reaches the agent.
- The config UI unit no longer fails with `226/NAMESPACE` on a fresh account: systemd now creates `~/.config/engined` and the state directory before starting it.
- engined restarts when a reload signal arrives before it has finished starting, instead of staying stopped.
- cursor is found as `cursor-agent` on PATH or in its versions directory, never as a bare `agent`. Grok, the renamed Cursor CLI, is found at `~/.grok/bin/agent-host` (or under `$GROK_HOME`) when `cursor-agent` is not on PATH, so it serves as the `cursor` engine. Its login under `~/.grok` is copied into the sandbox alongside Cursor's.
- A fresh install with no `config.toml` now enables the `claude` and `cursor` CLIs it finds, pinned at their installed versions, with the config UI left on. `install.sh` starts engined even before a config exists.
- The config UI's Starter page pins the installed claude or cursor version, so the engines it adds answer instead of being refused for a missing `agent_version`. It also proposes cursor by default now.

## [0.4.1] - 2026-12-12

- Windows: the Cursor port is listening before the server reports ready, so a connection made straight away is no longer refused.
- Windows: Docker bind mounts with a drive-letter host path resolve to the host, and pruning a config entry whose weights are missing no longer throws on a backslash path.
- Windows: the Cursor port refuses to start (exit 78) when another process already listens on 127.0.0.1 at that port, which Windows' non-exclusive bind would otherwise allow.
- Config edits keep a CRLF file's line endings (adding a route no longer appends LF lines), and edits write LF on Windows when the file is LF.
- Windows: with `windows_sandbox = "appcontainer"`, the AppContainer grant skips read-and-execute grants under `%SystemRoot%`, which every AppContainer can already read and which `icacls` refuses to change.
- Windows: inventory caches for upstream ids holding `:` and other reserved characters are written under percent-encoded directory names; other platforms keep their existing directories. Spec Dockerfile and build-context paths, and the Linux cursor install path, no longer mix separators on Windows.

## [0.4.0] - 2026-12-12

- Windows: `windows_sandbox = "appcontainer"` (off by default, untested on real Windows) runs claude, cursor and opencode in a per-launch AppContainer with only `internetClient`, ACLs on the workdir and launch home, and a kill-on-close Job object; `--doctor` reports whether a profile can be created.
- Windows: with `windows_sandbox = "appcontainer"`, cursor is found under `%LOCALAPPDATA%\\cursor-agent` (its installer's own layout), and the agent version check, `--doctor` and the agentic probes run in the same AppContainer launch a request uses; they still refuse when the key is off. cursor's Windows credential file is unconfirmed, so set `CURSOR_API_KEY`.
- Windows: `engined install` takes one elevated (UAC) step that exempts the agent AppContainers from the loopback restriction, so an agent redirected to engined's door on 127.0.0.1 works; `engined uninstall` removes it. Declining the prompt leaves the install working, redirected launches fail naming the fix, and `--doctor` reports the exemption. Containers now use eight fixed slot names per agent (`engined.<agent>.<n>`) instead of a name per launch.
- Windows 10/11 x64 build (`engined-windows-amd64.zip`): chat engines (OpenAI-compatible upstreams) only, serving 127.0.0.1:29200, config under `%APPDATA%`, data and state under `%LOCALAPPDATA%`, keys in Credential Manager, and `engined install` / `engined uninstall` for a per-user Task Scheduler logon task. Docker-backed engines and the agent CLIs (claude, cursor, opencode) report unavailable unless the AppContainer option below is on; config edits reload on save and the logon task runs with no console window.
- Refuse malformed bracketed hosts and close old connections on a hard port reload.
- The AUR, deb and rpm packaging scripts, the install script and the release workflows copy with `cp -R` instead of `cp -r`, which shellcheck 0.12 flags.
- The torch images (comfy, kokoro, both chatterbox engines) share one torch layer on a plain Ubuntu base and keep only gfx1151 kernels. Their weights move out of the images into each engine's `models_dir`, fetched sha256-pinned by `POST /engined/v1/engines/<id>/obtain`; chatterbox-en and chatterbox-multi can share one directory. **Set `models_dir` on kokoro, chatterbox-en and chatterbox-multi before upgrading.** Together the four images go from about 98 GB to 17 GB, with about 7 GB of weights alongside. ComfyUI no longer installs the workflow templates or embedded docs its web UI serves, which the door never proxies. `--build-arg GPU_TARGETS=all` keeps every AMD architecture, and `TORCH_BACKEND=cu130` or `cpu` builds for NVIDIA or no GPU, replacing `TORCH_INDEX`, which the hash-locked requirements had already broken.
- Python engine requirements (comfy, kokoro, piper), the llama and whisper image pins and the Node dependencies move to their newest releases.

## [0.3.7] - 2026-11-27

- The agentic probe keeps its scratch directories under `~/.cursor/worktrees`, so its re-proof can write inside the unit's sandbox.

## [0.3.6] - 2026-11-24

- `GET /engined/v1/engines` reports `max_concurrent` (comfy, tts, local llama), `languages` (tts, from the new `languages` engine key) and, for a running comfy, `output` and `checkpoints` read from its `/object_info`; each is absent when unknown, so the contract stays 6.
- `POST /engined/v1/comfy/:engine/:upstream/history` erases a caller's own finished Comfy prompt, its temp outputs and its temp uploads.

## [0.3.5] - 2026-11-23

- A keyring secret stored before the `service engined` prefix stays queued for its copy after an empty lookup, instead of being crossed off for good and showing as missing while the old item still exists.

## [0.3.4] - 2026-11-22

- A potluck spend file that does not parse refuses capped upstreams instead of reading as zero spend, so a torn write can no longer lift the donor cap.
- Atomic file writes fsync the temp file before renaming it into place.
- The daemon exits non-zero when shutdown fails instead of hanging until SIGKILL.
- The config UI replaces an empty bridge hop in `X-Forwarded-For` instead of trusting it.
- The mediated Comfy queue delete runs under the submission gate, so it cannot race a new prompt.
- A hard reload that fails to land keeps the old port.
- A bracketed `Host` with no closing bracket is refused.
- The tailnet name probe retries instead of caching its first miss for the life of the daemon.
- An image GET that finds its render expired deletes it.
- A successful swept attempt in the config UI no longer deletes another client's strike.
- An unparseable legacy keyring file is reported instead of being read as empty.
- The events stream sends an error frame when the engines snapshot cannot be built.
- `X-Forwarded-Proto` can upgrade an image URL to https but never pick another scheme or downgrade an https URL.
- `--help` says no command binds the door.

## [0.3.3] - 2026-11-21

- The door and the Cursor listener refuse a `Host` that is not an IP, `localhost`, `*.localhost`, this machine's hostname or tailnet name, or a name in the new `allowed_hosts` config key, so a rebound hostile name can no longer read the GET routes.

## [0.3.2] - 2026-11-21

- The remote transcription call no longer follows an upstream redirect, so a 307 cannot carry the provider key to another host.
- Request bodies being read at once share one 256 MiB budget. A body that would pass it gets 503 with Retry-After, so two parallel uploads at the cap no longer get the door OOM-killed.
- The donor monthly cap and a donor withdrawal also stop remote audio engines, agentic route redirects and the keyless launch forwarder, not only HTTP chat hops.
- The Cursor Run listener refuses a stream carrying an `Origin` or a `Sec-Fetch-Site` other than `none`.
- The security model no longer claims `Sec-Fetch-Site` refuses DNS rebinding, and names the GET routes a rebound page can read.

## [0.3.1] - 2026-11-21

- The release archive carries `engines/`, the Caddyfile and a `bunx` wrapper beside the binary, and the binary finds that tree itself, so `brew install` and the deb and rpm work without `ENGINED_INSTALL_DIR` or `ENGINED_BUNX`.
- The AUR launcher sets `ENGINED_INSTALL_DIR` and `ENGINED_BUNX`, so `engined --doctor` works from a shell.
- The AUR packages require bun 1.4.2 and suggest libsecret; the deb and rpm recommend libsecret, and the deb and rpm keep bubblewrap and passt as recommends.
- `packaging/aur/release.sh` stops when a checksum is malformed or no release run is found.

## [0.3.0] - 2026-11-21

- Docker launches refuse an `ExposedPorts` key that is not a single port.
- The comfy proxy rejects path-traversal in proxied paths and checks `object_info` names against an allowlist.
- A potluck 410 on a status report stops this process using that upstream, and the report repeats at most once an hour per fingerprint unless its status changes.
- The config UI token stays valid for the unit's lifetime, so `--configsvc-url` and Open Config UI keep working.
- The engines list reports `missing` when an engine has unmet `[[artifact]]` paths, so a client can offer Obtain.

## [0.2.21] - 2026-11-13

- `engined --probe` treats an engine that answers 503 as a failed proof (`FAIL`, exit 1), not a skip that passes the run.
- chatterbox image builds pass `--require-hashes` when pip-installing the Perth and chatterbox-v2 tarballs.
- The agent sandbox's network namespace sets every pasta forward it does not need to `none`. pasta's `auto` defaults let an agent reach UDP and TCP services bound to the host's loopback, and published any port the agent listened on to every host interface.

## [0.2.20] - 2026-11-13

- Agent sandboxes refuse to copy a login file that is a symlink, so a planted link can't pull a file from outside the sandbox into it.
- When the agent binary sits directly in a masked directory or an ancestor of the workdir, the sandbox shows just the binary instead of re-binding that whole directory, which undid the mask and exposed every file it hid.
- A sandbox whose workdir is a subdirectory of a git repo now shows git that ancestor repo, so `git` works in it.
- `GET /logs?tail=` with an empty value uses the default tail instead of failing.

## [0.2.19] - 2026-11-13

- An unhandled door error answers 500 with `internal error (id <uuid>)` instead of the error's message, which could quote internals or prompt text; the journal logs that id with the error's name and stack frames, never its message.
- Config validation writes its temporary copy owner-only (0600), since the candidate text can carry `configsvc.password_hash`.

## [0.2.18] - 2026-11-13

- `engined --prune-config` refuses an `--out` beside the source file, which wrote the pruned fragments over the source's own `config.d`.
- A llama engine restarted under its router (an operator stop or hold, a crash) takes its `keep_resident` pin and any in-flight lease again, so idle-stop no longer stops a pinned or busy container.
- `HEAD /engined/v1/engines/events` (and any reader that cancels the stream) unsubscribes from engine state changes instead of leaking a watcher and a keepalive timer per request.
- A streamed agentic answer whose stream is cancelled, as a stalled reader's is, kills the agent instead of letting the paid run finish for nobody.
- `POST /engined/v1/detokenize` answers 413 when the text would pass the same 4 Mi-character cap tokenize enforces, rather than building it.

- The comfy websocket bridge closes a caller that stops reading (16 MiB queued) instead of dropping frames, so a lost final message surfaces as a close, and caller frames are capped at 64 KiB.
- whisper refuses a request body over 256 MiB with 413, and runs at most `WHISPER_MAX_CONCURRENT` (default 2) streaming decodes at once, queueing `WHISPER_MAX_QUEUE` (default 8) more and answering 503 past that; set both with `[engine.env]`.
- Every engine container runs alone on its own internal network with an isolated gateway, so it can no longer reach the door, the LAN or the internet. Its port is published on `127.0.0.1` by a `socat` proxy sidecar (`engined-<id>.proxy`, `alpine/socat` pinned by digest) exactly as before; start, stop, crash detection and orphan adoption treat the engine, proxy and network as one unit. A running engine from an earlier build has no proxy, so it is replaced on its next start.
- kokoro, chatterbox-en and chatterbox-multi set `HF_HUB_OFFLINE=1` and bake everything they load, since their containers have no network: kokoro now bakes its voice packs, chatterbox-multi its pkuseg segmenter (fetched from GitHub on every start before) and the refs its Cangjie table resolves through. Rebuild all three images: one built earlier fails to start offline.
- Every engine container now runs with `--cap-drop ALL`, `--security-opt no-new-privileges` and `--pids-limit 4096`. The change is part of each container's spec digest, so a running engine is replaced on its next start.
- The config UI's secrets list includes potluck's callback secret, so the settings page shows whether it is stored and the missing-secrets count covers it.
- engined keeps its secrets under one keyring prefix: items carry `service engined` with the config's `service` as their `name`, so a config or the config UI can no longer read, overwrite or clear another program's keyring item. Existing secrets the config names move under the prefix on first read (the old item stays); the `secret-tool store` fix line names the new attributes.
- A container start that fails after `docker run` (readiness timeout, no host port) removes the container instead of leaving it holding its GPU, and a stop or hold that lands while a start is in flight removes the container that start created rather than letting it come up under the hold.
- Comfy queue reads, `/prompt`, queue deletes and `/interrupt` time out after 30 s, so a wedged comfy container no longer parks every later submission and cancel behind the submission gate.
- Restoring a config history entry whose file is gone answers 404, not a 500.
- Routes may set `log = "summary"`: successful sub-5s calls fold into one journal line per route per minute (count, p50, max); failures and slower calls still log in full.
- A model-list refresh that keeps failing logs the first error in full, then at most once per hour per source until it recovers.
- engined-tls sets `skip_install_trust` and the `--caddyfile` renderer emits tab-indented output, so container starts stop asking to install a CA and stop warning to run `caddy fmt`.
- `engined --probe` reports an engine that answers 503 as `SKIP <route>: <reason>` (with a skip count) rather than a failed proof, and a whisper 503 names why (missing image, missing artifact, GPU hold) instead of only "whisper is not available".
- `applySandboxFloor` removes the per-launch HOME when copying logins (or anything else after that home is created) throws, so a failed launch no longer leaks a directory.
- piper renders each line with the same timing: its per-phoneme duration jitter is off, which made whisper mishear a word in about 4% of renders.
- chatterbox-multi synthesizes again: its model now uses eager attention, since transformers 5 refused the alignment analyzer's attention outputs under SDPA and every request answered 502.
- Removing a `[[route]]` (and the same for a commented toml-edit entry) also takes the contiguous comment lines immediately above it; a comment separated by a blank line stays.
- A malformed percent-escape in `GET /openai/v1/models/<id>` or `POST /engined/v1/upstreams/<id>/refresh` answers 404 like any unknown id, not a 500.
- A malformed percent-escape in a config UI history entry, spec, logs, resources or obtain path answers 400, not a 500.
- `POST /engined/v1/probes` reads its body under the JSON routes' size and stall limits, so an oversized or trickled report is refused instead of buffered whole or held open.
- An agentic call whose `workdir` is or contains a `sandbox_mask` root (`/usr/local/src`, `/usr/local`, `/mnt`) is refused 400: the workdir bind re-exposed every checkout the mask hides.

## [0.2.17] - 2026-11-12

- An agentic launch on a box without `pasta` (package `passt`) is refused with a 503 naming the package, as a launch without `bwrap` is: it no longer runs in the host network namespace, where host loopback services and the X11 socket were reachable.

## [0.2.16] - 2026-11-12

- The release workflow builds its completions archive again: it stopped asking the CLI for a PowerShell completion, which the CLI no longer generates (v0.2.15 was tagged but never released for this reason).
- The agent version proof fetches into a private Bun cache and moves only the new pin into the shared cache after every probe passes (discarded on failure), so a probed agent can no longer write to the other pins the shared cache holds.
- Agentic launches no longer run a workdir's name as shell: a directory named with `$(...)` or quotes is opened as a path, and workdirs containing spaces launch again.
- Launch-home cleanup survives an agent that `chmod 000`s a directory under its home: the home is reopened with `chmod -R u+rwX` and removed again, a remaining failure is logged in one line, and the launch's own cleanup still runs.
- The agentic sandbox refuses a workdir that is or sits under /proc, /sys, /dev, /run, /tmp or /var/tmp: the workdir bind lands after the masks, so `/run/user/<uid>` handed the agent the user bus and an unsandboxed `systemd-run`.
- A symlinked agentic workdir (and a worktree git dir) is resolved once and that exact path is checked, bound and used as cwd, so a link flipped between the check and the bwrap launch cannot swap the bound tree.
- The agentic workdir (and a worktree git dir) is opened as a directory fd inside the launch, re-checked against the validated path, and bound with `--ro-bind-fd`, so swapping a parent directory between the check and bwrap's path lookup can no longer bind another tree (0 canary reads in 300 swap attempts, under pasta).
- The opencode Bun cache overlay is `<agent home>/bun`, no longer the parent of every launch home, so concurrent launches cannot read each other's in-progress homes.
- `POST /engined/v1/start` resolves a chain's first hop the way the chain does, so audio chains start; an agentic concurrency slot is held until a streamed run settles; a model switch records its target before the stop and only when that call launched; an inconclusive `docker inspect` no longer marks a live container stopped; array message content reaches an agent CLI as its text parts; `stream_stall_seconds` applies to remote and agentic streams.
- With `pasta` (passt) installed, each agent sandbox runs in a private network namespace that forwards only the door's loopback ports: the host's abstract X11 sockets and loopback-only services are unreachable, outbound HTTPS is unchanged. Without it the launch warns and keeps the host namespace.
- The config UI gives the same reason as the parser when a local-file field is set on an engine with no model store.
- Inventory, model-discovery, usage, donor-spend, comfy-binding and agentic-version state files are all written to a temp file and renamed into place.
- `engined completion <bash|zsh|fish>` and `engined man` are listed in `--help`, and `scripts/install.sh`, the AUR PKGBUILDs and the deb/rpm build install the completions and man page; `completion pwsh` is gone.
- A container engine's spec is loaded once per config build instead of twice.
- A llama engine cold-started by a chat request now carries the engine's `devices`, `group_add` and `env` overrides, the same container spec as `POST /engined/v1/start`.
- Completions (FIM) go through the chain runner: a client that hangs up before dispatch gets 499 and records no attempt, a failed call fills `engine_used`, a non-JSON upstream error body is wrapped as JSON, and `stream_stall_seconds` applies to FIM streams.
- A single-address audio call gets `chat_timeout_seconds` (default 600) and the stream-stall deadline, the same as a chain call.

- The agentic sandbox refuses workdir `/`, any workdir inside a hidden home directory (except the two worktree roots) and a forged `commondir`, and binds a worktree's git dir back under `sandbox_mask` paths.
- Each agent launch runs in its own `systemd-run --user --scope` with MemoryMax=2G, so one agent cannot OOM the door's cgroup; without `systemd-run` it warns and falls back.
- A request body that sends no chunk for 30 s is abandoned with a 408.
- Config UI login: concurrent wrong passwords count against the limit before the hash check, the minted sign-in token works for one exchange, and loopback token logins are not rate limited so a local process cannot lock the operator out.
- Config UI: `/api/diff` replaces a differing block whole past 4M table cells instead of exhausting memory, edit paths refuse `__proto__`, `constructor` and `prototype`, saving keeps `config.toml`'s mode and fsyncs before the rename, secret store and clear accept only items the saved config names, and a mixed-case `[configsvc] host` is lowercased.
- The llama preset INI writes a route's `filename` normalised, and refuses a line break, an absolute path or a `..` escape.
- GGUF metadata reads refuse an array claiming more elements than the file holds, skip fixed-size arrays in one step, and cap array nesting at 4, so a crafted file cannot stall the loop.
- Whisper and piper weight downloads pin a Hugging Face revision, check a sha256, and land via a `.part` rename, so a truncated or swapped file is never taken as present.
- Obtain commands shell-quote substituted values, so a `models_dir` with a space or `;` stays one word.
- Cap the user unit at MemoryMax=1100M (4×256 MiB upload copies plus door RSS) and MemorySwapMax=0.
- Skip the extra Blob.arrayBuffer copy of multipart audio uploads.
- Bound door header reads with a 255s idleTimeout (Bun's maximum); the timer is off once a request reaches the handler, so long non-streaming hops and streams are not cut.

- Comfy image uploads pin `type=input`, `subfolder=` and `overwrite=false` rather than forwarding caller-chosen placement.
- The keyless launch forwarder allows only `/v1/messages`, `/v1/messages/count_tokens` and `/v1/models`, rejects encoded slashes, and caps the body.
- Claude's caller system prompt is passed as a file in the launch HOME (`--append-system-prompt-file`), not as argv, so it is not readable via `/proc` and cannot trip E2BIG.
- A throw during engine start no longer leaves the engine wedged in `warming`; the next start can run.
- `sandbox_mask` (default `/usr/local/src`, `/mnt`, `/media`, `/srv`) is tmpfs'd in the agent sandbox before the workdir bind, so a launch aimed at one checkout cannot read its siblings.
- Agentic launches refuse a workdir that is, contains, or sits inside the operator home or credential paths (`~/.ssh`, `~/.gnupg`, `~/.claude`, `~/.cursor`, `~/.config/cursor`, `~/.aws`, keyrings, engined's state dir), and bind a linked worktree's git dir only when git's own backlink names that workdir.
- Piper's `onnx` is 1.22.0, and the chatterbox image pins Perth and chatterbox-v2 by sha256.
- Every agentic engine (claude, cursor, opencode) runs under the `bwrap` sandbox, which now masks the operator's home: only the workdir, a linked worktree's git dir, the agent's binary, Bun's cache and the launch's own HOME are visible. claude's and cursor's logins are copied into that HOME, mode 0600. A box without `bwrap` refuses every agentic call.
- Bun's install cache is mounted through a throwaway overlay, since `bunx` will not start from a read-only one; this needs a `bwrap` with `--tmp-overlay`.
- The sandbox shows `/etc/resolv.conf`'s target back when it lives under `/run`, so an agent resolves its provider's host on a systemd-resolved box.
- A provider key never enters an agent: a routed claude dials a keyless door route that adds the key. The sandbox also masks `/var/tmp`, so host unix sockets there stay out of reach.
- The door refuses a fetch whose `Origin` matches its own host, which only DNS rebinding produces.
- The `openrouter-anthropic` route sends the `wire_model` OpenRouter accepts.
- Engine images install their Python dependencies from hash-locked requirements, pin every `FROM` by digest, and fetch chatterbox's word aligner from a sha256-pinned copy, since torchaudio's own host serves an expired certificate.
- The AUR package recommends `bubblewrap`, which every agentic engine needs.

## [0.2.14] - 2026-11-08

- The engines and models listings report translation and rerank probe verdicts (`probes`), and the probe grades the English of `translate = true` routes.
- Translation routes default to the multilingual `medium` Whisper model, since `large-v3-turbo` does not translate.
- Config edits append every new `[[table]]` entry as text, so an added entry no longer lands among the comments.
- Config UI: the drag handle is a real button.
- The comfy image now builds ComfyUI at `7a28332`, which loads MOSS-Image natively (`UNETLoader`, `CLIPLoader` type `moss_image`, FLUX.2 VAE).

## [0.2.13] - 2026-10-20

- Config UI: Use the Add wizard beside the Chains and Upstreams Add boxes carries the id already typed there into the wizard's id field.
- A wildcard catalog route reports `capabilities.context_in` from the provider's own `/models` row (OpenRouter, Together, Groq, Mistral, LM Studio, vLLM, Anthropic), so clients stop guessing a window. A declared `context_in` still wins.
- A remote route on OpenAI, DeepSeek or the Gemini API reports the provider's published context window for the model families engined knows, since those `/models` rows state none.
- Config UI: the Map draws configs past mermaid's 500-edge default instead of failing with `Edge limit exceeded`.

## [0.2.12] - 2026-10-19

- Config UI: the bundle check also runs on page load and on sign-in. A tab left on the sign-in form across a restart now reloads onto the new UI when it signs in, instead of running the old bundle against the new backend.

## [0.2.11] - 2026-10-19

- The door and the Cursor listener serve on every interface, so other machines reach `http://<host>:29200` directly; the door no longer refuses a non-loopback `Host`. The config UI stays on loopback by default. Restricting who reaches the door is the operator's call.

## [0.2.10] - 2026-10-19

- A route can rewrite the request on its hop: `strip_params` drops named fields and `[route.set_params]` sets them, applied just before the request is posted upstream, after the engine-args merge.
- Config UI: the shell page is served only to same-origin GETs and carries `X-Frame-Options: DENY`.

## [0.2.9] - 2026-10-18

- Config UI: the Add wizard's chain path shows what a `@/<chain-id>` hop inserts, the same line the Chains card shows. A route hop has no extra line.
- A request may name a chain as `@/<chain-id>` as well as its bare id. When that one segment is also a route model id, the chain wins.
- Config UI: a chain hop lists the leaf addresses it inserts, walking nested chains. A cycle shows `includes itself` instead of looping.
- Config UI: Add hops… omits a disabled chain, so a hop that parse would drop is not offered. A disabled chain already on the draft stays, marked dropped.
- Config UI: Add hops… still lists a chain that would loop back to the one being edited, and that row cannot be selected. The reason is the cycle path.
- A chain row on `/openai/v1/models` includes `declared_hops`, the hop strings as written, including `@/<chain-id>`. `hops` stays the expanded leaves dispatch walks.
- Config UI: the sign-in page reloads once when the served module script is not the bundle still in memory, so a restart that keeps the same package version still loads the new UI.
- `POST /openai/v1/images/generations` and `/images/edits` stream `progress`, `preview`, then `image` (or `error`) when the request sends `Accept: text/event-stream`. Every other request stays one JSON body.
- `POST /openai/v1/audio/translations` streams the same way as transcriptions when the request sends `Accept: text/event-stream`. A JSON request is unchanged.
- Config UI: Host checks probe the translation verb; a stored secret can be cleared; a lockout response carries `Retry-After`.
- Config UI: a History load that fails shows an empty line. Copy failed flashes when the clipboard write refuses.
- Config UI: a route-test skip says why; browser callers send Origin/Referer; idle auth sessions are swept.
- The door trusts `X-Forwarded-For` only when Caddy set the hop header. JSON bodies are capped; internal errors stay off the wire.
- Shutdown refuses when a container stop fails. A non-JSON image inspect is an error.
- CLI: one argv parser; `--json` and the exit codes match the fleet. Calls that hang `secret-tool`, journal, systemctl, release, or engines-list are bounded.

## [0.2.8] - 2026-10-18

- Config UI: an About view, and the version beside the title, show the engined version this UI was built with. The door's commit and contract are shown when the door answers.
- Host checks skip an agent whose engines are all disabled, and skip bubblewrap when opencode is. A disabled cursor engine no longer fails the report because its binary is absent.
- Config UI: a failed host check puts a red exclamation mark on the Host checks link in the sidebar.
- Config UI: Add hops… has Select all visible, which ticks the hops on screen in the order listed. A filter longer than the 200 shown leaves the rest unticked.
- A chain hop may be `@/<chain-id>`. That inserts the named chain's hops in order. A cycle is a parse error. A disabled chain contributes nothing. Add hops… lists the other chains. A request still names a chain by its bare id.

## [0.2.7] - 2026-10-18

- Config UI: "Add hops…" on the Chains view and in the Add wizard opens a dialog to filter the
  choices, tick any number and add them at once, in the order ticked. Hops the chain already has are
  not offered again (the Chains view offered them before), and a catalog of thousands of ids lists
  the first 200 matches. Hops on the Chains view can be dragged to reorder, beside ↑/↓.

## [0.2.6] - 2026-10-18

- piper: the image builds again (Python 3.14 base; onnxruntime has no 3.15 wheel), and word timings
  come back for sentences with function words such as "on" or "the" instead of being dropped.
- piper: a route's `filename` picks the voice from `models_dir` (spec `route_file_env`, optional
  `[[volume]]`); any published Piper voice works, patched at start for word timings. The baked
  voice stays the default. A request for a voice route switches the container to that route's file.
- Config: `[engine.env]` sets a container engine's environment, merged over the spec's `env`. kokoro
  reads `KOKORO_VOICE` and `KOKORO_LANG_CODE` (`a` or `b`) from it and fails fast on an unknown value.
- Config: `devices` and `group_add` on an `[[engine]]` replace the spec's GPU devices and groups for
  that container (empty means none), so a box without ROCm needs no spec edit. The comfy, kokoro and
  chatterbox Dockerfiles take `--build-arg TORCH_INDEX=` to build against the CPU torch wheels.

## [0.2.5] - 2026-10-18

- whisper: no hardcoded `-t 16`; `threads` in `[engine.args]` sets the thread count on both the server
  and the streaming path, and whisper.cpp's own default applies when it is unset.
- whisper: the model is the route's `filename` alone. Only the weights an enabled route names have to
  be on disk, a start that names no model loads the first route's file, and the spec lists the q5
  quantisations (`small.en-q5_1`, `medium.en-q5_0`, `large-v3-turbo-q5_0`) with their obtain
  commands. A spec marks such weights `route_file = true` on their `[[artifact]]`.
- llama: `models_max` may be below the number of roles; roles then share that many resident models,
  a cold role evicting the least recently used idle one. It may not be below the number of
  `keep_resident` roles.
- Config: a disabled route no longer counts toward the roles `models_max` must cover.
- Config UI: chain hops offer every model in an enabled wildcard route's cached catalog, and a hop
  onto a catalog model reads as served rather than "matches no route".

## [0.2.4] - 2026-10-17

- Config: a disabled route, or any route on a disabled engine or upstream, may name a `filename`
  that is not on disk yet. engined and the config UI no longer refuse the whole config over weights
  nothing will load.

## [0.2.3] - 2026-10-17

- Config UI: the Map tints chains, engines and upstreams in their own colours, with a legend that
  also shows what a disabled entry looks like.
- Config UI: an upstream no route uses says so on its tile and card, with how to give it one: an
  upstream alone serves no models.
- Config UI: an Add wizard, opened beside each Add box, connects a hosted provider in one pass
  (upstream, key into the keyring, engine and routes, with presets for OpenAI, OpenRouter, Google AI,
  Anthropic, Groq, Mistral and DeepSeek), adds a shipped local engine, or builds a chain from its
  hops. Chain hops no longer offer a wildcard route, which is a catalog rather than one model.

## [0.2.2] - 2026-10-17

- Config UI: every engine says what it is and links to its project, on its tile, its card and in
  the starter wizard. A spec declares this with `description` and `homepage` (an https URL); every
  shipped spec carries both.
- Config UI: kinds read in plain words ("text to speech", not `tts`); engine state and upstream egress
  are icons; disabled engines show as disabled rather than unavailable; a tile whose weights are missing
  links straight to Obtain. Shipped engines not yet in the config can be added from a list, an engine
  with many routes gets a filter, the logs panel follows new lines, and Usage covers 7 or 31 days.
- Config UI: delete and rename open as modals instead of growing the card header; field help is shown
  in full; one route form is open at a time; the Overview counts disabled engines as disabled.
- Config UI: a Map view draws the pending config as a Mermaid flowchart: chains, engines grouped by
  kind, and upstreams grouped by how far a call travels (this box, local network, internet), with
  disabled entries dashed. It fills the window and pans, zooms, fits and copies its Mermaid source.
  Mermaid loads only when the Map opens: the build now splits chunks, so the other views load what
  they did before.
- Config UI: a route's Test sends the request that route serves (speech, transcription, embeddings,
  rerank, completions), not always a chat request; image routes say they have no cheap test.
- Config UI: on a first run, the "cannot read config" error from before any save no longer marks the
  first save and reload as failed.

## [0.2.1] - 2026-10-17

- Config UI: each llama engine card shows estimated resident memory (GGUF size plus KV cache at the
  route's ctx-size and cache types), the largest on-demand model, and the box's total and
  available memory, with a warning when they do not fit; the route form shows the per-route estimate.
  On a hybrid model only the full-attention layers (and MTP layers) count toward the KV cache.
- Config UI: the raw editor marks validation problems inline, the starter wizard's default
  proposal always validates, and checkboxes sit beside their labels.
- TLS bridge: Caddy's admin API is off. With the bridge on host networking it sat on the host's
  127.0.0.1:2019, and nothing reloads Caddy through it.
- `--prune-config` removes its scratch discovery directory when it finishes or refuses.
- Release: `.deb` and `.rpm` packages for x64 and arm64 are attached to each GitHub release. They
  ship a standalone binary, so they need no bun.

## [0.2.0] - 2026-10-17

### Config

- New `[configsvc]` table (`enable`, `host`, `port`, `password_hash`) for the config
  web UI. engined validates it (argon2id hash, port distinct from `listen_port`
  and `cursor_port`) and otherwise ignores it. `enable` defaults to false;
  `password_hash` is optional.
- `config.schema.json` is a JSON Schema of `config.toml`, generated from the
  parser's key sets (`bun run schema`); `config.example.toml` points at it with
  a `#:schema` directive for Taplo / Even Better TOML.

### Door

- `engined --configsvc` runs a config web UI (Preact; shell with sign-in, a
  saved-versus-running banner and a pending-changes diff so far) for the `engined-configsvc` unit: read, validate, edit with
  comments kept, diff and save `config.toml` with history and an audit line,
  reload engined, and see its status, models, secrets and host checks. Sign-in
  is a token logged at each start or `[configsvc] password_hash`.
- `[configsvc] host` is now the name clients dial, not a bind address: the UI always listens on
  loopback, and a non-loopback host gets an HTTPS site (`:29444`) in the `engined-tls` Caddyfile, which
  `engined --caddyfile TEMPLATE OUT` renders before Caddy starts. The UI accepts that bridged `Host`
  with an https `Origin`, marks its cookie `Secure`, and logs the https URL. `0.0.0.0` is refused.
- `bun run test:e2e` (also `gate --e2e`) runs one Chromium smoke of the config UI: every view renders
  without a script error, a route field edit shows its diff, saves one changed line and
  hot-reloads a scratch door.
- `GET /api/shipped` lists the shipped engines with their default weights directory contents.
- Editing a config that lacks a table no longer fails on the first `addEntry` to it.
- `GET /api/history/:name` returns one kept file. `GET /api/logs/:engine`, `GET /api/resources/:engine` and `POST /api/dependents` join the config UI's API.
- The build is `bun build --outdir=dist`: `dist/main.js` plus the config UI's hashed assets
  and `dist/configsvc/ui/index.html`. The installer, the release tarball and both AUR
  packages ship all of `dist/`; `--configsvc` changes its working directory to the
  bundle's, where Bun looks for those assets.
- `scripts/install.sh` installs, enables and restarts `engined-configsvc.service` (also on a box with no config, where it prints `engined --configsvc-url` as the next step), sandboxed
  like the daemon with only `~/.config/engined` writable.
- Releases attach a prebuilt `engined-<version>.tar.gz`; the AUR `engined` package
  installs from it instead of building.
- `POST /engined/v1/upstreams/:id/refresh` fetches that upstream's model list
  now.

- `POST /engined/v1/engines/:id/obtain` runs the engine spec's missing `[[artifact]]`
  obtain commands and streams their output as SSE (`step`, `line`, then `exit`
  events). 404 when the spec declares none, 409 while one is already running.
- `engined --doctor [--json]` checks the host (docker, `/dev/kfd` and `/dev/dri`,
  bwrap, each agent's binary, the keyring, the listen, cursor and config UI
  ports, each engine's `models_dir`) and prints one line per check with its fix.
  It exits 1 when a check fails and works without a valid config.
- `engined --configsvc-url` prints the URL the config UI unit last logged
  (`configsvc: <url>`), and says why when there is none. `engined --hash-password`
  reads one line from stdin and prints the argon2id hash for
  `[configsvc] password_hash`.

- `GET /engined/v1/engines` reports `config_sha256` (the config text the running
  config was loaded from) and, beside `config_error`, `config_error_sha256` (the
  text of the failed attempt).

- A config parse failure carries the path of what is at fault (file, table,
  entry index, key) beside its unchanged message, for tools that point at the
  field.

- A missing or invalid `config.toml` no longer exits 78 at startup. The door
  binds `listen_port` (read from the file when it can be, else 29200), answers
  503 with the error on every route, and reports it as `config_error` on
  `GET /engined/v1/engines`. A reload loads the config and brings it live.
  A port already in use still exits 78.
- `SIGUSR1` is a hard reload: it stops every container engined started,
  answers pending requests 503, reloads the config and rebinds `listen_port`
  and `cursor_port` when they changed. `SIGHUP` stays a hot reload and now
  refuses a port change, reporting `config_error` that names USR1.

## [0.1.1] - 2026-10-17

### Door

- A config file with a TOML syntax error is reported as
  `file:line:column: invalid TOML: <reason>`, at startup and in
  `config_error` after a failed reload, instead of a bare "invalid TOML".

## [0.1.0] - 2026-10-17

First public release.

### Door

- One OpenAI-shaped door on loopback for chat, embeddings, speech,
  transcription and images; consumers name a `model`, engined picks the engine.
- Engines start on demand, hold one resident model per role, and stop when
  idle. Chains fall back across engines and record which one answered.
- Fill-in-the-middle over llama.cpp's `/infill`, a vision bridge that captions
  an image for a text-only route, token counting from a GGUF's own vocabulary
  without loading weights, and per-day usage totals that keep no request
  content.
- `config.d/*.toml` fragments beside `config.toml`, picked up on reload, so a
  tool can add an engine and its routes for the length of a run and remove
  them after.
- `x-engined-queue-ms` on chat and completions: how long the call waited for
  a llama slot, separate from how long it took.
- A streamed llama answer whose caller stops reading is cut after
  `stream_stall_seconds` (default 60) so it cannot hold a slot forever; a
  slow model never trips it.
- Remote upstreams with keyring-held secrets, egress ceilings and extra
  request headers.

### Agentic engines

- `claude`, `opencode` and `cursor` as engines, each with writing disabled and
  a floor probe that re-proves it on every version change.

### Engines

- Shipped images for llama.cpp, whisper.cpp, ComfyUI, Chatterbox, Kokoro and
  Piper, optimised for AMD Strix Halo; any engine can point at another image
  through `spec_dir`.

### Packaging

- AUR packages `engined` (release tag) and `engined-git` (main). Both install
  to `/usr/lib/engined` with the `systemd --user` units in
  `/usr/lib/systemd/user`; `ENGINED_INSTALL_DIR` tells the daemon where.

### Licence

- MIT. Upstream projects and models are credited in
  [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
