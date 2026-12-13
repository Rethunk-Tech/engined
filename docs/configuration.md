# Configuration

`config.toml` lives at `$XDG_CONFIG_HOME/engined/config.toml`
(`~/.config/engined/config.toml` when XDG is unset). `config.example.toml` in
the repo root is a worked reference for every engine this repo ships a spec
for; `src/config-example.test.ts` parses it with the real loader.

Every rule here is fatal at parse.

Five tables describe a machine, none owning another: `[[upstream]]` is where
the bytes come from (`base_url`, `secret`, `egress`); `[[engine]]` is a way to
execute a request; `[[model]]` is an optional capability record; `[[route]]`
pairs an engine with an upstream and, where one applies, a model, and carries
everything specific to that pairing (`filename`, `role`, `vision`, `translate`,
`fim`, `keep_resident`, `wire_model`, `display_name`, `streaming`, `log`,
`slot_long_threshold`, `vision_bridge`, `split_messages`, `args`,
`strip_params`, `set_params`). `[[chain]]` is an ordered fallback list of route
addresses.

## config.d fragments

`$XDG_CONFIG_HOME/engined/config.d/*.toml` (`~/.config/engined/config.d/` when
XDG is unset) is read in sorted filename order and appended to the main file's
`[[engine]]`, `[[upstream]]`, `[[model]]`, `[[route]]` and `[[chain]]` arrays.
A missing directory is silent. A name starting with `.` is never read.

A fragment may declare only those five arrays; `listen_port`, `[potluck]`,
`[configsvc]` and every other file-root key is a parse error naming the
fragment. Every other rule (unknown keys, a duplicate `id`, an unresolved
route, a `filename` outside `models_dir`) runs on the merged result and names
the file the entry came from.

A tool may drop `config.d/<name>.toml` with its own engine and routes, send
`SIGHUP`, and delete the file when done. A failed reload keeps the running
config and reports `config_error`; `engined --engines --json` still exits 0
with that JSON on stdout and the `config_error` string on stderr.

## Config versus spec

An engine's shape is not configuration. Every engine engined launches is a
directory shipped at `engines/<id>/` (`spec.toml`, the Dockerfile when the
image is built locally, any file the container mounts). `config.toml` names the
engine and supplies only what varies by install.

An engine that is only a remote address has nothing to launch and names its
upstream instead: `base_url`, `secret` and `egress` live there.

## The closed key set

The key list is closed per table and at the file root:
`src/configKeys.ts`'s `TOP_KEYS`, `ENGINE_KEYS`, `UPSTREAM_KEYS`, `MODEL_KEYS`,
`ROUTE_KEYS`, `CHAIN_KEYS`, `POTLUCK_KEYS` and `CONFIGSVC_KEYS`. A typo'd key
(`listen_prot`, `[[routes]]`) is a parse error. Second-valued keys above 2147483
(`setTimeout`'s ceiling) are a parse error naming the key.

| Key                                                                                                                                                                                                      | Applies to                                                                                                                                                                                                                                                                    |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `listen_port`, `cursor_port`                                                                                                                                                                             | file root: integers 1 to 65535, must differ. Defaults 29200 and 29201. `deploy/Caddyfile.cursor` proxies the same two ports                                                                                                                                                   |
| `chat_timeout_seconds`, `agent_timeout_seconds`                                                                                                                                                          | file root: greater than 0, at most 2147483. Defaults 600 and 3600                                                                                                                                                                                                             |
| `stream_stall_seconds`                                                                                                                                                                                   | file root: same bounds, default 60; see [Notes on keys](#notes-on-keys)                                                                                                                                                                                                       |
| `agentic_concurrency`                                                                                                                                                                                    | file root: positive integer, default 4. Live agentic launches; a further call is 429 with `Retry-After`                                                                                                                                                                       |
| `allowed_hosts`                                                                                                                                                                                          | file root: DNS names the door and Cursor listener accept in `Host`, besides IP literals, `localhost`, `*.localhost`, this machine's hostnames and its tailnet name. Others are refused 403. Default empty                                                                     |
| `sandbox_mask`                                                                                                                                                                                           | file root: absolute paths tmpfs'd inside the agent sandbox before the workdir bind. Default `/usr/local/src`, `/mnt`, `/media`, `/srv`. Empty list disables                                                                                                                   |
| `windows_sandbox`                                                                                                                                                                                        | file root: Windows only. `"appcontainer"` runs claude, cursor and opencode in a per-launch AppContainer with the `internetClient` capability and ACLs on the workdir and launch home; `"off"` (default) refuses them. Untested on real Windows                                |
| `[potluck]` (`callback_url`, `callback_secret`)                                                                                                                                                          | file root: where a donated upstream's liveness is posted. Both required when the table is present; `callback_secret` names `service` and `username` (no `header`)                                                                                                             |
| `cursor_secret`                                                                                                                                                                                          | file root: keyring item (`service`, `username`) holding a Cursor API key. Each cursor launch, read-only check and model discovery gets a one-hour token minted from it as `CURSOR_AUTH_TOKEN`; the key never reaches the agent                                                |
| `[configsvc]` (`enable`, `host`, `port`, `password_hash`)                                                                                                                                                | file root: the config web UI; see [Notes on keys](#notes-on-keys)                                                                                                                                                                                                             |
| `id`                                                                                                                                                                                                     | every `[[engine]]`, `[[upstream]]`, `[[model]]` and `[[chain]]` (a `[[route]]` has none). An engine or upstream id matches `^[A-Za-z0-9][A-Za-z0-9._-]*$` because it becomes a state path                                                                                     |
| `disable`                                                                                                                                                                                                | every `[[engine]]`, `[[upstream]]`, `[[route]]` and `[[chain]]`                                                                                                                                                                                                               |
| `spec_dir`                                                                                                                                                                                               | override the shipped spec directory (a privilege decision: see [security-model.md](security-model.md))                                                                                                                                                                        |
| `models_dir`                                                                                                                                                                                             | engines with a host model tree                                                                                                                                                                                                                                                |
| `models_max`                                                                                                                                                                                             | llama resident-model budget across roles; fatal below the number of distinct `keep_resident` roles on enabled local routes                                                                                                                                                    |
| `languages`                                                                                                                                                                                              | `[[engine]]`, `tts` only: BCP-47 codes (`["en", "pt-BR"]`), reported verbatim by `GET /engined/v1/engines`                                                                                                                                                                    |
| `devices`, `group_add`                                                                                                                                                                                   | `[[engine]]`, container engines only: string arrays replacing the spec's; see [Notes on keys](#notes-on-keys)                                                                                                                                                                 |
| `env`                                                                                                                                                                                                    | `[[engine]]` as `[engine.env]`, container engines only: string to string; see [Notes on keys](#notes-on-keys)                                                                                                                                                                 |
| `args`                                                                                                                                                                                                   | `[[engine]]` as `[engine.args]`, `[[route]]` as `[route.args]`: see [Args](#args)                                                                                                                                                                                             |
| `idle_stop_seconds`                                                                                                                                                                                      | how long an engine may sit unheld before it stops. Default 900                                                                                                                                                                                                                |
| `ready_timeout_s`                                                                                                                                                                                        | how long a start may take to pass its readiness probe                                                                                                                                                                                                                         |
| `drain_timeout_seconds`                                                                                                                                                                                  | how long a submission waits for the engine to be free; greater than zero, default 15 minutes; see [Notes on keys](#notes-on-keys)                                                                                                                                             |
| `agent_version`                                                                                                                                                                                          | agentic engines; substituted as `{agent_version}`, never `@latest`                                                                                                                                                                                                            |
| `kind`                                                                                                                                                                                                   | an engine with no spec directory, taking a built-in spec                                                                                                                                                                                                                      |
| `base_url`, `secret`, `egress`, `wire`                                                                                                                                                                   | `[[upstream]]` only. `wire` is `"openai"` or `"anthropic"`. The id `local` is reserved for this box: a `base_url` or `secret` on it is a parse error                                                                                                                          |
| `default_model`, `model_refresh_seconds`                                                                                                                                                                 | `[[engine]]` for `claude` and `cursor` only: see [Model discovery](#model-discovery)                                                                                                                                                                                          |
| `inventory_max_age_seconds`, `inventory_refresh_seconds`                                                                                                                                                 | `[[upstream]]` only: how long a cached provider `/models` list stays usable, and how often to re-fetch it (default 3600). Max age is required when a wildcard route names the upstream and must be greater than zero; refresh must be less than max age                       |
| `headers`                                                                                                                                                                                                | `[[upstream]]` only: extra string headers on every remote hop (e.g. `anthropic-version`). Keys matching the auth header `secret` names, or `Host`, are refused (case-insensitive)                                                                                             |
| `fingerprint`                                                                                                                                                                                            | `[[upstream]]` only: a potluck donation's identity, 64 lowercase hex characters; present only on an upstream this box did not declare                                                                                                                                         |
| `exclude_models`                                                                                                                                                                                         | `[[upstream]]` only: globs (`*` any run incl. `/`, `?` one char) or `/regex/` entries matched against wire ids; matches vanish from the wildcard catalog, the models list and dispatch. A declared route whose wire id matches is a config error                              |
| `monthly_cap_usd`                                                                                                                                                                                        | `[[upstream]]` only: cost ceiling per UTC month, from the cost the upstream reports. A hop that would exceed it is skipped                                                                                                                                                    |
| `scheme` on `secret`                                                                                                                                                                                     | the auth prefix (e.g. `"Bearer"`) before the credential; absent sends the raw value. `secret` itself is `service`, `username`, `header`                                                                                                                                       |
| `engine`, `upstream`, `model`, `wire_model`, `display_name`, `filename`, `role`, `vision`, `translate`, `keep_resident`, `streaming`, `log`, `input`, `output`, `context_in`, `context_out`, `reasoning` | `[[route]]`: see [Route keys](#route-keys)                                                                                                                                                                                                                                    |
| `fim`                                                                                                                                                                                                    | `[[route]]`, local llama only: opts into `POST /openai/v1/completions` (llama-server `/infill`) alongside chat; see [http-api.md § Fill-in-the-middle](http-api.md#fill-in-the-middle)                                                                                        |
| `slot_long_threshold`                                                                                                                                                                                    | `[[route]]`, local llama with merged `parallel` `>= 2`: token count at or above which a request goes to a LONG slot. Default 4096; see [tuning.md § Cache-aware slot placement](tuning.md#cache-aware-slot-placement)                                                         |
| `vision_bridge`                                                                                                                                                                                          | `[[route]]`, `role = "chat"` only: address of a `role = "vision"` route on the same box that captions an image attachment before dispatch. Parse error on another role; fatal at load if unresolved; see [http-api.md § Vision bridge](http-api.md#vision-bridge)             |
| `strip_params`, `set_params`                                                                                                                                                                             | `[[route]]`: applied just before the upstream post, after engine-args merge (the caller beats `[engine.args]`; `set_params` beats the caller). `strip_params` is an array of JSON keys dropped; `set_params` a table of scalars forced. The same key in both is a parse error |
| `hops`                                                                                                                                                                                                   | `[[chain]]`: route addresses, or `@/<chain-id>` to insert that chain's hops. A cycle is a parse error                                                                                                                                                                         |

## Notes on keys

- `stream_stall_seconds`: when the client holds the socket open but reads nothing for this long while a chunk waits, the upstream is cancelled, the lease released, and provenance records a client stall.
- `[configsvc]`: `password_hash` is an argon2id hash from `engined --hash-password`; absent, the unit mints a one-time token at start. `port` must differ from `listen_port` and `cursor_port`. `host` is the name clients dial, not a bind address: the UI always listens on loopback.
- `languages`: nothing validates the engine against them. Absent, the listing carries none.
- `devices`, `group_add`: apply to llama and comfy too. An empty array means none; absent leaves the spec's value. Torch-based images (comfy, kokoro, the chatterbox pair) carry only gfx1151 kernels. For other AMD cards pass `--build-arg GPU_TARGETS=all` (or a list such as `"gfx1100 gfx1151"`); for NVIDIA, `--build-arg TORCH_BACKEND=cu130` with `devices = ["nvidia.com/gpu=all"]` (CDI); for neither, `TORCH_BACKEND=cpu`.
- `env`: keys match `[A-Za-z_][A-Za-z0-9_]*`; a number or boolean value is a parse error naming the key. A key replaces the spec entry of the same name; the rest append. Kokoro and piper refuse `[engine.args]`, so env tunes them: kokoro reads `KOKORO_VOICE` (default `af_heart`) and `KOKORO_LANG_CODE` (`a` or `b`, default `a`) and refuses to start on anything else.
- `drain_timeout_seconds`: only the comfy proxy holds submissions (see [http-api.md](http-api.md#comfy)). It is a ceiling against a wedged container, not a render-length estimate; raise it when a real render runs past it. `0` is refused.

## Model discovery

For `claude` and `cursor`, discovery lays the provider's models under the declared `[[route]]`s (a declared route for the same model wins; `disable = true` hides it) and caches the list in the state dir. It refreshes every `model_refresh_seconds` (default 3600), using `ANTHROPIC_API_KEY` or the Claude CLI login under `CLAUDE_CONFIG_DIR` (else `~/.claude`) for claude. It logs `models: <engine>: found N, added A, removed R` or `unchanged`.

A failed refresh keeps the previous list and logs `models: <engine>: refresh failed (<reason>); keeping N cached, fetched M min ago`. That age, or a failure line repeating every interval, means the list is stale.

An engine with no `[[route]]` is served entirely from discovery. `default_model` is the route `model` the menu marks `default`; absent, it is the newest Sonnet (claude) or the model Cursor marks default.

`opencode` has no discovery: its routes are brains engined dials back through its own door (`wire_model = "@/llama/ornith"`), so routes stay declared.

## Route keys

- `model = "*"` is the catalog wildcard: legal only on a remote `openai-http` engine (no `models_dir`). It forbids `filename`, `role`, `vision`, `translate`, `fim`, `keep_resident`, `wire_model`, `slot_long_threshold`, `vision_bridge`, `split_messages` and `[route.args]`. `@/engine/*` is not a served address.
- `wire_model` is the id the upstream knows, sent in `model`'s place, for a real id containing a `/` the address grammar cannot carry.
- `display_name` is a human label, not an address; omitted from `/openai/v1/models` when unset.
- `streaming` overrides the engine spec's answer for this route.
- `log = "summary"` folds successful sub-5s calls on the route into one journal line per minute (count, p50, max). Failures and slower calls log in full; absent logs every call.
- `input` / `output` (modality lists), `context_in` / `context_out` (token windows) and `reasoning` (effort words) are the capability fields a `[[model]]` row may declare, overridden here when a provider tier differs.
- `filename`, `role` and `keep_resident` live on the route, not the model: `ornith` on `llama` has a GGUF file and a role, `ornith` through `claude` has neither.
- `keep_resident = true` asks for that GGUF to be the one its role returns to. Warmth is guaranteed against idleness, never contention: a request for a different model on the same role wins the swap, and this only decides what loads again once nothing is waiting. Two routes declaring it on one role, or one on a route with no role, is fatal at parse. It also pins the container up: an engine holding one never idle-stops and keeps its share of the pool until engined reloads.

`translate` is the explicit opt-in to `/openai/v1/audio/translations`; omitted and `false` do not serve that path. Opting in is not a claim the English is right: on large-v3-turbo-q8_0 the same audio transcribed correctly and translated wrong, so the English can be confident and false. Only an `stt` route may declare it. Whisper handed the translate flag with English-only weights transcribes silently, which is why the door refuses the path rather than forwarding the flag. See [http-api.md § Translations](http-api.md#translations).

`vision` says what a `role = "vision"` model does with an image:

| `vision`     | What the model does           | Probe question ([engines.md](engines.md#vision-fidelity-llama-vulkan)) |
| ------------ | ----------------------------- | ---------------------------------------------------------------------- |
| `"describe"` | reads a scene back in prose   | name two colours in order                                              |
| `"read"`     | recognises printed characters | read back a generated digit string                                     |

It is required on a vision route and a parse error on any other. It has no default: the wrong kind's probe fails a model that is working correctly, with nothing pointing at the config.

## Pruning routes discovery makes redundant

`engined --prune-config CONFIG --out OUTPUT` writes a copy of the config without the `[[route]]` blocks `GET /engined/v1/engines` reports as `duplicate` or `retired` findings (an ambient `claude` or `cursor` route with no `upstream`), plus any `[[model]]` block whose routes were all removed.

|             |                                                                               |
| ----------- | ----------------------------------------------------------------------------- |
| Edit        | the text, so comments and ordering survive; `--out` must differ from `CONFIG` |
| `config.d/` | fragments are pruned too, written to `config.d/` beside `OUTPUT`              |
| Comments    | a comment above a removed block stays                                         |
| Offline     | refuses, writing nothing, if any enabled engine's list cannot be fetched      |
| Report      | prints each removal and a count per engine, and checks `OUTPUT` still loads   |

## Turning something off

`disable = true` on an `[[engine]]`, `[[upstream]]`, `[[route]]` or `[[chain]]` takes it out of service without deleting it:

```toml
[[engine]]
id      = "openai"
kind    = "openai-http"
disable = true
```

A disabled engine drops every route naming it; a disabled upstream drops every route naming it; a disabled route drops just that pairing; a disabled chain is not served. A chain hop whose engine, upstream, route or chain is disabled drops silently out of that chain, and a chain left with no hops drops too.

The entry survives and `GET /engined/v1/engines` reports it with `disabled: true` and `state: "unavailable"`: see [http-api.md](http-api.md#engine-state). What drops is everything that would validate it: its models are not checked against a `models_dir`, its secret is never resolved, its container is never probed. A reload that disables a running engine tears its container down.

`[[model]]` takes no `disable`: disable the routes directly.

## Required keys depend on what the entry describes

| Entry                                | Required                                                            | Absent by construction                                                                                                                                    |
| ------------------------------------ | ------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `[[route]]` on a llama engine        | `engine`, `upstream`, `model`, `filename`, `role`                   | :                                                                                                                                                         |
| `[[route]]` on an agentic engine     | `engine`                                                            | `filename`, `role`                                                                                                                                        |
| `[[route]]` wildcard (`model = "*"`) | `engine`, `upstream`, `model`                                       | `filename`, `role`, `vision`, `translate`, `fim`, `keep_resident`, `wire_model`, `slot_long_threshold`, `vision_bridge`, `split_messages`, `[route.args]` |
| `[[engine]]`, every kind             | `id`                                                                | :                                                                                                                                                         |
| `[[upstream]]`, an address only      | `id`, `egress`; a missing `base_url` parses and refuses at dispatch | :                                                                                                                                                         |
| `[[upstream]]` named by a wildcard   | `inventory_max_age_seconds`                                         | :                                                                                                                                                         |
| `[[upstream]]` `exclude_models`      | optional; no declared `[[route]]` may match                         | :                                                                                                                                                         |

`filename` and `role` exist to account for occupancy; an agentic attempt is never resident.

`egress` lives on the upstream because it answers where the bytes go: `claude` pointed at `moonshot` and at `openrouter` share an engine and differ only in upstream.

A request's `max_egress` is a ceiling compared against a route's egress via `EGRESS_RANK {none, lan, remote}` and `withinCeiling()`, never a bare `<` on the strings.

## Args

`[engine.args]` carries an engine's process flags and `[route.args]` a route's, rendered into that route's section of the presets INI.

**Route args beat engine args, config args beat spec args, and the floor beats everything.**

**On a remote engine, `[engine.args]` are wire parameters**, handed to the dialect the door speaks: ElevenLabs' `model_id` for STT, `reasoning_effort` and anything else an OpenAI-shaped upstream takes for chat. The caller's own body wins over the configured default.

A caller can unset one by sending the key as an explicit `null`: it is dropped from the request rather than forwarded. A `null` written in `[engine.args]` itself is sent.

**What load refuses because the llama preset INI would misread it.** A local llama route's `model` becomes a `[section]` header and each arg a `key = value` line. The `model` refusal applies only where a preset is written; the arg refusals apply to every engine kind:

| Value                          | Refused                                                                                                                                                  |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `model` on a local llama route | `[`, `]`, `=`, a line break, or a leading `;` or `#`. Other routes keep only the `/` rule, so `model = "opus[1m]"` is fine on an agentic or remote route |
| `filename`                     | a line break                                                                                                                                             |
| an arg key, on any engine      | empty, leading or trailing whitespace, `=`, `[`, `]`, a line break, a leading `;` or `#`, and `model` itself                                             |
| an arg value, on any engine    | a line break                                                                                                                                             |

## Paths

`~/.local/share/` in a config path means engined's own data home (XDG data home), not literally the caller's home, so a configured `models_dir` stays a sibling of the install directory when `XDG_DATA_HOME` moves both. Any other tilde path is an ordinary home reference.

The model tree is a sibling of the install directory, never inside it: `install.sh` syncs the install directory with `rsync --delete`.

## Secrets

Secrets never live in the config. A remote upstream names a keyring entry, with an optional `scheme` for a provider that expects an auth prefix:

```toml
secret = { service = "elevenlabs-api", username = "scribe", header = "xi-api-key" }
```

```sh
secret-tool store --label='engined elevenlabs-api/scribe' service engined name elevenlabs-api username scribe
```

engined reads, stores and clears only items carrying `service engined`; the config's `service` is the item's `name` attribute under it. A secret stored before that prefix, at `service <service> username <username>`, is copied under it on first read, but only for the refs the config named when a prefixed build first ran (`keyring-legacy.json` in the state directory). The old item is left in place.

A ref that missed that copy shows as missing while the old item exists. Delete `keyring-legacy.json` and restart `engined` and `engined-configsvc`, or copy one by hand:

```sh
secret-tool lookup service elevenlabs-api username scribe \
  | secret-tool store --label='engined elevenlabs-api/scribe' service engined name elevenlabs-api username scribe
```

Resolution is per request and never cached: see [security-model.md](security-model.md). An engine with no key configured reports `unavailable` naming the exact `secret-tool store` line that fixes it.
