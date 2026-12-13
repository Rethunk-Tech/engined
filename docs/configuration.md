# Configuration

`config.toml` lives at `$XDG_CONFIG_HOME/engined/config.toml`
(`~/.config/engined/config.toml` when XDG is unset). `config.example.toml` in
the repo root is a worked, committed reference covering every engine this repo
ships a spec for; `src/config-example.test.ts` parses it with the real loader
on every run, so it cannot go stale.

Every rule here is fatal at parse. A daemon serving a config it cannot fully
trust is worse than one that refuses to start.

Five tables describe a machine, none owning another: `[[upstream]]` is where
the bytes for a request come from and carries `base_url`, `secret` and
`egress` — an engine has no address of its own. `[[engine]]` is a way to
execute a request. `[[model]]` is optional, declared only where there is a
capability worth recording. `[[route]]` pairs an engine with an upstream and,
where one applies, a model, and carries everything specific to that pairing:
`filename`, `role`, `vision`, `translate`, `fim`, `keep_resident`, `wire_model`,
`display_name`, `streaming`, `log`, `slot_long_threshold`, `vision_bridge`, `split_messages`, `args`,
`strip_params`, `set_params`.
`[[chain]]` is an ordered fallback list of route addresses.

## config.d fragments

`$XDG_CONFIG_HOME/engined/config.d/*.toml` (`~/.config/engined/config.d/`
when XDG is unset), read in sorted filename order and appended to the main
file's `[[engine]]`, `[[upstream]]`, `[[model]]`, `[[route]]` and `[[chain]]`
arrays. A missing `config.d` directory is normal and silent — most installs
have no fragments. A name starting with `.` is never read, so an editor's lock
or swap file (`.#foo.toml`) cannot break a reload.

A fragment may declare only those five arrays. `listen_port`, `[potluck]`, `[configsvc]` and every other file-root key is a parse error naming the fragment, since it would shadow or fight the main file's depending on merge order. Every other rule (unknown keys, a duplicate `id`, a route that
does not resolve, a `filename` outside `models_dir`) runs on the merged
result exactly as if everything had been declared in one file, and still
names the file the offending entry actually came from.

A short-lived fragment is the typical use: a tool drops
`config.d/<name>.toml` declaring its own throwaway engine and routes, sends
`SIGHUP` to reload, and deletes the file when it is done. A failed reload
(a bad fragment, same as a bad main file) keeps the config already running
and reports it via `config_error`, exactly as a bad `config.toml` does. `engined --engines --json` still exits 0 with that JSON on stdout, and writes the `config_error` string to stderr.

## Config versus spec, and why the split is not tidiness

An engine's _shape_ is not configuration. Every engine engined launches is a
directory shipped with the repo at `engines/<id>/`, holding a `spec.toml`, the
Dockerfile when the image is built locally, and any file the container needs
mounted. `config.toml` names the engine and supplies only what varies by
install.

An engine that is merely a remote address has nothing to launch and names its
upstream instead: `base_url`, `secret` and `egress` live there, never on the
engine.

## The closed key set

Only keys engined's own logic reads stay first-class, and that list is closed
per table and at the file root — `src/configKeys.ts`'s `TOP_KEYS`,
`ENGINE_KEYS`, `UPSTREAM_KEYS`, `MODEL_KEYS`, `ROUTE_KEYS`, `CHAIN_KEYS`,
`POTLUCK_KEYS` and `CONFIGSVC_KEYS` each enforce their own. A typo'd key
(`listen_prot`, `[[routes]]`, `[[engines]]`) is a parse error by design rather
than a silent no-op. `listen_port` and `cursor_port` are integers 1–65535 and
must differ. Second-valued keys that would overflow `setTimeout` (above
2147483) are a parse error naming the key.

| Key                                                                                                                                                                                                      | Applies to                                                                                                                                                                                                                                                                                                                                                                                     |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `listen_port`, `cursor_port`                                                                                                                                                                             | file root — integers 1–65535, must differ. Defaults 29200 and 29201. `deploy/Caddyfile.cursor` proxies those same two backends; a changed port is a changed Caddyfile, or the TLS bridge aims at a listener that is not there                                                                                                                                                                  |
| `chat_timeout_seconds`, `agent_timeout_seconds`                                                                                                                                                          | file root — must be greater than 0 and at most 2147483 (`setTimeout`'s signed-32-bit millisecond ceiling). Defaults 600 and 3600                                                                                                                                                                                                                                                               |
| `stream_stall_seconds`                                                                                                                                                                                   | file root — same bounds, default 60. Aborts a streamed llama answer whose client reads nothing for this long; see [Notes on keys](#notes-on-keys)                                                                                                                                                                                                                                              |
| `agentic_concurrency`                                                                                                                                                                                    | file root — positive integer, default 4. Live dispatch-path agentic launches; a further call is 429 with `Retry-After`                                                                                                                                                                                                                                                                         |
| `allowed_hosts`                                                                                                                                                                                          | file root — DNS names the door and Cursor listener accept in `Host`, besides IP literals, `localhost`, `*.localhost`, this machine's hostnames and its tailnet name. Other names are refused 403. Default empty.                                                                                                                                                                               |
| `sandbox_mask`                                                                                                                                                                                           | file root — absolute paths tmpfs'd inside the agent sandbox before the workdir bind. Default `/usr/local/src`, `/mnt`, `/media`, `/srv`. Empty list disables.                                                                                                                                                                                                                                  |
| `windows_sandbox`                                                                                                                                                                                        | file root — Windows only. `"appcontainer"` runs claude, cursor and opencode in a per-launch AppContainer with the `internetClient` capability and ACLs on the workdir and launch home; `"off"` (default) refuses them. Untested on real Windows.                                                                                                                                               |
| `[potluck]` (`callback_url`, `callback_secret`)                                                                                                                                                          | file root — where a donated upstream's liveness is posted. Both keys are required when the table is present; `callback_secret` names `service` and `username` (no `header`: the callback bearer is not an upstream secret)                                                                                                                                                                     |
| `cursor_secret`                                                                                                                                                                                          | file root — keyring item (`service`, `username`) holding a Cursor API key. Each cursor launch, its read-only check and its model discovery get a one-hour token minted from it as `CURSOR_AUTH_TOKEN`; the key never reaches the agent. For a box with no interactive CLI login                                                                                                                |
| `[configsvc]` (`enable`, `host`, `port`, `password_hash`)                                                                                                                                                | file root — the config web UI; see [Notes on keys](#notes-on-keys)                                                                                                                                                                                                                                                                                                                             |
| `id`                                                                                                                                                                                                     | every `[[engine]]`, `[[upstream]]`, `[[model]]` and `[[chain]]` — a `[[route]]` has no id. An engine or upstream id must match `^[A-Za-z0-9][A-Za-z0-9._-]*$`: it becomes a state path (`llama/<id>/preset.ini`, `upstreams/<id>/inventory.json`), so `/`, `..` or a leading dot is a parse error                                                                                              |
| `disable`                                                                                                                                                                                                | every `[[engine]]`, `[[upstream]]`, `[[route]]` and `[[chain]]`                                                                                                                                                                                                                                                                                                                                |
| `spec_dir`                                                                                                                                                                                               | override the shipped spec directory (a privilege decision — see [security-model.md](security-model.md))                                                                                                                                                                                                                                                                                        |
| `models_dir`                                                                                                                                                                                             | engines with a host model tree                                                                                                                                                                                                                                                                                                                                                                 |
| `models_max`                                                                                                                                                                                             | llama resident-model budget across roles; fatal below the number of distinct `keep_resident` roles on enabled local routes                                                                                                                                                                                                                                                                     |
| `languages`                                                                                                                                                                                              | `[[engine]]`, `tts` engines only — BCP-47 codes (`["en", "pt-BR"]`), reported verbatim by `GET /engined/v1/engines`; see [Notes on keys](#notes-on-keys)                                                                                                                                                                                                                                       |
| `devices`, `group_add`                                                                                                                                                                                   | `[[engine]]`, container engines only — string arrays replacing the spec's; see [Notes on keys](#notes-on-keys)                                                                                                                                                                                                                                                                                 |
| `env`                                                                                                                                                                                                    | `[[engine]]` as `[engine.env]`, container engines only — string keys to string values; see [Notes on keys](#notes-on-keys)                                                                                                                                                                                                                                                                     |
| `args`                                                                                                                                                                                                   | `[[engine]]` as `[engine.args]`, and `[[route]]` as `[route.args]` — see [Args](#args)                                                                                                                                                                                                                                                                                                         |
| `idle_stop_seconds`                                                                                                                                                                                      | how long an engine may sit unheld before it stops. Default 900                                                                                                                                                                                                                                                                                                                                 |
| `ready_timeout_s`                                                                                                                                                                                        | how long a start may take to pass its readiness probe                                                                                                                                                                                                                                                                                                                                          |
| `drain_timeout_seconds`                                                                                                                                                                                  | how long a submission waits for the engine to be free before it is refused; greater than zero, default 15 minutes; see [Notes on keys](#notes-on-keys)                                                                                                                                                                                                                                         |
| `agent_version`                                                                                                                                                                                          | agentic engines; substituted as `{agent_version}`, never `@latest`                                                                                                                                                                                                                                                                                                                             |
| `kind`                                                                                                                                                                                                   | an engine that ships no spec directory and takes a built-in spec                                                                                                                                                                                                                                                                                                                               |
| `base_url`, `secret`, `egress`, `wire`                                                                                                                                                                   | `[[upstream]]` only — where the bytes come from and what wire shape it speaks (`"openai"` or `"anthropic"`). The id `local` is reserved for this box: declaring it with a `base_url` or `secret` is a parse error, so no config or learned name can point it off-machine                                                                                                                       |
| `default_model`, `model_refresh_seconds`                                                                                                                                                                 | `[[engine]]` for `claude` and `cursor` only — see [Model discovery](#model-discovery)                                                                                                                                                                                                                                                                                                          |
| `inventory_max_age_seconds`, `inventory_refresh_seconds`                                                                                                                                                 | `[[upstream]]` only — how long a cached provider `/models` list stays usable, and how often to re-fetch it (default 3600). Max age is required when a wildcard route names this upstream, must be greater than zero, and refresh must be less than max age                                                                                                                                     |
| `headers`                                                                                                                                                                                                | `[[upstream]]` only — extra string headers sent on every remote hop. The motivating case is `anthropic-version`. Keys that would override the auth header `secret` names, and `Host`, are refused at parse (case-insensitive)                                                                                                                                                                  |
| `fingerprint`                                                                                                                                                                                            | `[[upstream]]` only — a potluck donation's identity, 64 lowercase hex characters. Present only on an upstream this box did not declare as its own                                                                                                                                                                                                                                              |
| `exclude_models`                                                                                                                                                                                         | `[[upstream]]` only — array of globs (`*` any run incl. `/`, `?` one char) or `/regex/` entries matched against the provider's wire ids; matching ids vanish from the wildcard catalog, the models list and dispatch. A declared route whose wire id matches is a config error                                                                                                                 |
| `monthly_cap_usd`                                                                                                                                                                                        | `[[upstream]]` only — cost ceiling per UTC month, from the cost the upstream itself reports. A hop that would exceed it is skipped                                                                                                                                                                                                                                                             |
| `scheme` on `secret`                                                                                                                                                                                     | the auth prefix (e.g. `"Bearer"`) a provider expects before the resolved credential; absent means the header carries the raw value. `secret` itself is `service`, `username`, and `header`                                                                                                                                                                                                     |
| `engine`, `upstream`, `model`, `wire_model`, `display_name`, `filename`, `role`, `vision`, `translate`, `keep_resident`, `streaming`, `log`, `input`, `output`, `context_in`, `context_out`, `reasoning` | `[[route]]` — the pairing and everything specific to it; see [Route keys](#route-keys)                                                                                                                                                                                                                                                                                                         |
| `fim`                                                                                                                                                                                                    | `[[route]]`, a local llama route only — opts the route into `POST /openai/v1/completions`, llama-server's fill-in-the-middle over `/infill`. Answers alongside chat on the same route rather than claiming a role of its own — see [http-api.md § Fill-in-the-middle](http-api.md#fill-in-the-middle)                                                                                          |
| `slot_long_threshold`                                                                                                                                                                                    | `[[route]]`, a local llama route whose merged `parallel` is `>= 2` — the vocab-only token count at or above which a request is placed on a LONG slot rather than a SHORT one. Default 4096 — see [tuning.md § Cache-aware slot placement](tuning.md#cache-aware-slot-placement)                                                                                                                |
| `vision_bridge`                                                                                                                                                                                          | `[[route]]`, a `role = "chat"` route only — the address of a `role = "vision"` route on the same box that bridges an image attachment into a caption before dispatch, parse error on a route that is not `role = "chat"` and fatal at load if it does not resolve to a served `role = "vision"` route — see [http-api.md § Vision bridge](http-api.md#vision-bridge)                           |
| `strip_params`, `set_params`                                                                                                                                                                             | `[[route]]` — applied on the hop just before the request is posted upstream, after engine-args merge (caller still beats `[engine.args]`; `set_params` then beats the caller). `strip_params` is an array of JSON keys dropped from the body; `set_params` is a table of scalar values forced onto it. Naming the same key in both is a parse error that names `strip_params` and `set_params` |
| `hops`                                                                                                                                                                                                   | `[[chain]]` — an ordered list of route addresses, or `@/<chain-id>` to insert that chain's hops in order. A cycle is a parse error. A disabled chain contributes nothing                                                                                                                                                                                                                       |

## Notes on keys

- `stream_stall_seconds`: when the client holds the socket open but reads nothing for this long while a chunk waits, the upstream is cancelled, the lease released, and provenance records a client stall.
- `[configsvc]`: `password_hash` is an argon2id hash from `engined --hash-password`; absent, the unit mints a one-time token at start. `port` must differ from `listen_port` and `cursor_port`. `host` is the name clients dial, not a bind address: the UI always listens on loopback.
- `languages`: nothing validates the engine against them. Absent, the listing carries no `languages` for the engine.
- `devices`, `group_add`: apply to llama and comfy too. An empty array means none (a box without a ROCm GPU); absent leaves the spec's value. Torch-based images (comfy, kokoro, the chatterbox pair) carry only gfx1151 (Strix Halo) kernels. For other AMD cards pass `--build-arg GPU_TARGETS=all` (or a list such as `"gfx1100 gfx1151"`); for NVIDIA, `--build-arg TORCH_BACKEND=cu130` with `devices = ["nvidia.com/gpu=all"]` (CDI); for neither, `TORCH_BACKEND=cpu`.
- `env`: keys match `[A-Za-z_][A-Za-z0-9_]*`; a number or boolean value is a parse error naming the key. A key replaces the spec entry of the same name, the rest append. Engines whose `command` is image-defined (kokoro, piper) refuse `[engine.args]`, so env tunes them: kokoro reads `KOKORO_VOICE` (default `af_heart`) and `KOKORO_LANG_CODE` (`a` or `b`, default `a`) and refuses to start on anything else.
- `drain_timeout_seconds`: only the comfy proxy holds submissions, which makes an unscoped `/interrupt` safe (see [http-api.md](http-api.md#comfy)). It is the ceiling that stops a wedged container parking every later submission, not a render-length estimate; raise it when a real render runs past it. `0` is refused at load.

## Model discovery

For `claude` and `cursor`, discovery lays the provider's models under the declared `[[route]]`s (a declared route for the same model wins; `disable = true` hides it) and caches the list in the state dir. It refreshes every `model_refresh_seconds` (default 3600), using `ANTHROPIC_API_KEY` or the Claude CLI login under `CLAUDE_CONFIG_DIR` (else `~/.claude`) for claude. It logs `models: <engine>: found N, added A, removed R` or `unchanged`.

A failed refresh (no network, a rejected or expired login) keeps the previous list and logs `models: <engine>: refresh failed (<reason>); keeping N cached, fetched M min ago`. That age, or a failure line repeating every interval, means the list is stale.

An engine with no `[[route]]` is served entirely from discovery. `default_model` is the route `model` the menu marks `default`; absent, it is the newest Sonnet (claude) or the model Cursor itself marks default.

`opencode` has no discovery: an engined opencode route is a brain engined dials back through its own door (`wire_model = "@/llama/ornith"`), so a provider model opencode lists would bypass the door's egress and accounting. Its routes stay declared.

## Route keys

- `model = "*"` is the catalog wildcard: legal only on a remote `openai-http` engine (no `models_dir`). It forbids `filename`, `role`, `vision`, `translate`, `fim`, `keep_resident`, `wire_model`, `slot_long_threshold`, `vision_bridge`, `split_messages` and `[route.args]`. `@/engine/*` is not a served address.
- `wire_model` is the id the upstream knows, sent in `model`'s place, for a real id containing a `/` the address grammar cannot carry.
- `display_name` is a human label, not an address; omitted from `/openai/v1/models` when unset.
- `streaming` overrides the engine spec's answer for this route, for a provider tier that cannot chunk what its siblings can.
- `log = "summary"` folds successful sub-5s calls on the route into one journal line per minute (count, p50, max). Failures and slower calls log in full; absent logs every call.
- `input` / `output` (modality lists), `context_in` / `context_out` (token windows) and `reasoning` (effort words) are the capability fields a `[[model]]` row may declare, overridden here when a provider tier differs.

On a `[[route]]`, `keep_resident = true` asks for that GGUF to be the one its
role returns to. `filename`, `role` and `keep_resident` all live on the route,
not the model — `ornith` on `llama` has a GGUF file and a role, `ornith`
through `claude` has neither.

`translate` is the explicit opt-in to `/openai/v1/audio/translations`. The
default is to omit it. An omitted key, and `translate = false`, do not serve
that path. Opting in does not make the verb production-safe: on
large-v3-turbo-q8_0 the same audio transcribed correctly and translated wrong
("the black cat" became "the black man", "wooden table" became "bed"), so the
English can be confident and false. Only an `stt` route may declare the key.
The other failure it guards is silent too: whisper handed the translate flag
with English-only weights transcribes rather than erroring, which is why the
door refuses the path instead of forwarding the flag. See
[http-api.md § Translations](http-api.md#translations).

`vision` says what a `role = "vision"` model does with an image, which the
role itself does not — both take an image and answer in text, so nothing else
on a route tells them apart:

| `vision`     | What the model does                            | Probe question ([engines.md](engines.md#vision-fidelity-llama-vulkan)) |
| ------------ | ---------------------------------------------- | ---------------------------------------------------------------------- |
| `"describe"` | reads a scene back in prose                    | name two colours in order                                              |
| `"read"`     | recognises the characters printed in the image | read back a freshly generated digit string                             |

It is required on a vision route and a parse error on any other — not
defaulted, because the default would be wrong for whichever kind it did not
name, and a reader sent the describer's check fails it while working
correctly with nothing in that failure pointing at the config. Sending
either probe question to the other model fails a model that is working
correctly.

Warmth is guaranteed against idleness, never
against contention: occupancy is still one model per role, so a request for a
different model on the same role wins the swap and this only decides what loads again once nothing is waiting. Two routes
declaring it on one role is fatal at parse, as is declaring it on a route with
no role -- both are unsatisfiable rather than merely unwise.

It pins the container up as well, because idle-stop stops the whole container
rather than unloading a model. An engine holding one never idle-stops and
keeps its share of the pool until engined reloads. That is the cost, and it is
why this is per model and opt-in.

Everything else passes through untouched. A first-class key not on that list
is a bug in the list rather than a passthrough.

## Pruning routes discovery makes redundant

`engined --prune-config CONFIG --out OUTPUT` writes a copy of the config without the `[[route]]` blocks `GET /engined/v1/engines` reports as `duplicate` or `retired` findings (an ambient `claude` or `cursor` route with no `upstream`), plus any `[[model]]` block whose routes were all removed.

|             |                                                                                                                                           |
| ----------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| Edit        | the text, so comments, ordering and every other byte survive; never writes in place (`--out` must differ from `CONFIG`)                   |
| `config.d/` | fragments are pruned too and written to `config.d/` beside `OUTPUT`                                                                       |
| Comments    | a comment sitting above a removed block stays                                                                                             |
| Offline     | asks each provider afresh and refuses, writing nothing, if any enabled engine's list cannot be fetched, so an offline box deletes nothing |
| Report      | prints each removal and a count per engine, and checks that `OUTPUT` still loads                                                          |
| Apply       | review the diff, back up the live file, copy `OUTPUT` over it, then reload                                                                |

## Turning something off

`disable = true` on an `[[engine]]`, `[[upstream]]`, `[[route]]` or `[[chain]]`
takes it out of service without deleting it — four levels, not one flat list,
because a weight, a key, a single pairing, or a whole fallback order can each
be the thing not on this box yet:

```toml
[[engine]]
id      = "openai"
kind    = "openai-http"
disable = true
```

A disabled engine drops every route naming it; a disabled upstream drops every
route naming _it_; a disabled route drops just that one pairing, its siblings
survive; a disabled chain is not served at all. A chain hop whose engine,
upstream or route is disabled drops silently out of that chain rather than
failing it — the rule is over the resolved hop address, not the engine
segment alone — and a hop onto a disabled chain drops the same way. A chain
left with no hops drops too. `chain-public`,
written with one local hop and three remote ones, serves the local hop alone
while `claude` and `openai` stay disabled.

The entry itself survives, marked, and `GET /engined/v1/engines` reports it
with `disabled: true` and `state: "unavailable"` — see
[http-api.md](http-api.md#engine-state). What drops is everything that would
_validate_ it: its models are not checked against a `models_dir`, its secret is
never resolved, and its container is never probed. That is what lets an engine
be turned off precisely because its weights or its key are not on this box, and
a reload that disables a running engine tears its container down.

`[[model]]` takes no `disable`: it would mean "every route naming this model
drops", which is disabling those routes directly, and a route may name a model
with no `[[model]]` row at all.

## Required keys depend on what the entry describes

| Entry                                | Required                                                            | Absent by construction                                                                                                                                    |
| ------------------------------------ | ------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `[[route]]` on a llama engine        | `engine`, `upstream`, `model`, `filename`, `role`                   | —                                                                                                                                                         |
| `[[route]]` on an agentic engine     | `engine`                                                            | `filename`, `role`                                                                                                                                        |
| `[[route]]` wildcard (`model = "*"`) | `engine`, `upstream`, `model`                                       | `filename`, `role`, `vision`, `translate`, `fim`, `keep_resident`, `wire_model`, `slot_long_threshold`, `vision_bridge`, `split_messages`, `[route.args]` |
| `[[engine]]`, every kind             | `id`                                                                | —                                                                                                                                                         |
| `[[upstream]]`, an address only      | `id`, `egress`; a missing `base_url` parses and refuses at dispatch | —                                                                                                                                                         |
| `[[upstream]]` named by a wildcard   | `inventory_max_age_seconds`                                         | —                                                                                                                                                         |
| `[[upstream]]` `exclude_models`      | optional; no declared `[[route]]` may match                         | —                                                                                                                                                         |

`filename` and `role` are absent from an agentic route because both exist to
account for occupancy, and an agentic attempt is never resident — the
reasoning that makes them fatal on a llama route is what makes them
inapplicable here.

`egress` lives on the upstream, not the engine, because it
answers "where do these bytes actually go", a question an engine alone cannot
answer — `claude` pointed at `moonshot` and `claude` pointed at `openrouter`
share an engine and differ only in upstream.

A request declares `max_egress`
as a ceiling, compared against a route's egress via the ordered
`EGRESS_RANK {none, lan, remote}` and `withinCeiling()` — never a bare `<`/`<=`
on the strings themselves, since alphabetically `"lan" < "none" < "remote"`
would admit a `lan` hop under a `"none"` ceiling.

## Args

**Everything tunable is config, and it goes as deep as the route.**
`[engine.args]` carries an engine's process flags and `[route.args]` carries a
route's, rendered into that route's section of the presets INI.

Precedence is one line: **route args beat engine args, config args beat spec
args, and the floor beats everything.**

**On a remote engine, `[engine.args]` are wire parameters, not process
flags** — there is no process. They are handed to whichever dialect the door is
speaking: ElevenLabs' `model_id` for STT, `reasoning_effort` and anything else
an OpenAI-shaped upstream takes for chat, where the caller's own body wins over
the configured default.

A caller can also _unset_ one, by sending the key as an explicit `null`: the
key is then dropped from the request rather than forwarded as a null. Without
that a wire default could be overridden but never removed, which strands any
caller whose own recovery from a vendor 400 is to drop the parameter and retry
-- engined would put the configured value straight back. A `null` written in
`[engine.args]` itself is unaffected: that is the operator asking to send one.

**What load refuses because the llama preset INI would misread it.** A local
llama route's `model` becomes a `[section]` header and each arg a `key =
value` line. The `model` refusal applies only where a preset is written; the
arg key and value refusals apply to every engine kind, local or remote:

| Value                                                        | Refused                                                                                                                                                      |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `model` on a local llama route                               | `[`, `]`, `=`, a line break, or a leading `;` or `#`. Other routes keep only the `/` rule, so `model = "opus[1m]"` is fine on an agentic or remote route     |
| `filename`                                                   | a line break                                                                                                                                                 |
| an arg key, `[engine.args]` or `[route.args]`, on any engine | an empty key, leading or trailing whitespace, `=`, `[`, `]`, a line break, a leading `;` or `#`, and `model` itself, which the preset writes from `filename` |
| an arg value, on any engine                                  | a line break                                                                                                                                                 |

## Paths

`~/.local/share/` in a config path means "wherever engined's own data lives" —
the same base that gives the install directory — not literally the caller's
home. That one prefix routes through the XDG data home so a configured
`models_dir` stays a sibling of the install directory even when
`XDG_DATA_HOME` moves both. Any other tilde path is an ordinary home
reference.

The model tree is deliberately a **sibling** of the install directory, never
inside it: `install.sh` syncs the install directory with `rsync --delete`, and
nothing under it survives a sync it is not part of. The model tree is ~90 GB
that no download step would replace.

## Secrets

Secrets never live in the config. A remote upstream names a keyring entry,
with an optional `scheme` for a provider that expects an auth prefix before
the credential (e.g. `"Bearer"` — absent means the header carries the raw
value):

```toml
secret = { service = "elevenlabs-api", username = "scribe", header = "xi-api-key" }
```

```sh
secret-tool store --label='engined elevenlabs-api/scribe' service engined name elevenlabs-api username scribe
```

engined reads, stores and clears only items carrying `service engined`; the
config's `service` is the item's `name` attribute under it, so a config cannot
point engined at another program's login item. A secret stored before that
prefix, at `service <service> username <username>`, is copied under it the first
time it is read, but only for the refs the config named when a prefixed build
first ran (`keyring-legacy.json` in the state directory). The old item is left
where it is.

A ref that missed that copy (absent from the config then, or crossed off after
one empty read by an earlier build) shows as missing while the old item still
exists.
Delete `keyring-legacy.json` and restart `engined` and `engined-configsvc`: the
next start records the current config's refs and the next read copies them. Or
copy one by hand:

```sh
secret-tool lookup service elevenlabs-api username scribe \
  | secret-tool store --label='engined elevenlabs-api/scribe' service engined name elevenlabs-api username scribe
```

Resolution is per request and never cached — see
[security-model.md](security-model.md). An engine with no key configured
reports `unavailable` naming the exact `secret-tool store` line that fixes it,
rather than failing at first use.
