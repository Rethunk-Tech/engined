# engined

Contributor map. `README.md` orients; `HUMANS.md` is the runbook. This file
covers test tiers, the config/spec split, and invariants.

An acceptance criterion nobody has actually proven stays recorded here even
when the feature looks done, because deleting it erases the only record that
it is unproven.

Implementation: `src/`, Bun and TypeScript. Acceptance criteria and engine
traps live beside the code they govern.

## Testing

Two required tiers and one opt-in browser smoke:

- `src/*.test.ts` — CI: parse, dispatch, chain-advance, provenance against a
  fake upstream. Nothing installed.
- `test/local/*.test.ts` — `ENGINED_LOCAL=1`, serial against real containers.
  Never in CI. **The constraint is free memory, not a running container.**
  `requireMemoryFor` (`test/local/exclusive.ts`) reads `MemAvailable` and
  refuses only when the pool cannot hold what the suite is about to load; an idle
  llama-server holds no weights. Only comfy (~42 GiB) and llama (~35 GiB) are large
  enough to contend, so only their suites check. Stopping the unit is never a
  precondition. Run as `bun run test:local` (not by pointing `bun` at the
  directory).
- `e2e/` — one Playwright (Chromium) smoke of the config UI against a scratch door and a copy of
  `config.example.toml`. Opt-in: `gate --e2e` or `bun run test:e2e`; a bare `gate` and CI skip it.
  It needs `bunx playwright install chromium` once.

No mocks — traps are tool behaviour; substitutes are injected functions with
real defaults and recorded output.

Guards with failing tests: one container start under concurrent load; one llama
owner under cross-role load; port-in-use exits 78; Comfy diffusion through a
real checkpoint when weights are present.

**Translation quality on large-v3-turbo-q8_0 is poor, so `translate = true` sits on the multilingual `medium` route instead.**

|         |                                                                                                                                                                                                            |
| ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Verb    | `/openai/v1/audio/translations` works end to end                                                                                                                                                           |
| Failure | English can be confidently wrong ("gato" → "man", "mesa de madera" → "bed") while the same audio transcribes perfectly; the loss is in the model's translation head                                        |
| Default | omits `translate` and does not serve the verb                                                                                                                                                              |
| Opt-in  | `translate = true` is explicit and is not a claim the English is right                                                                                                                                     |
| Probe   | `engined --probe` sends one synthesised Spanish clip to a `translate = true` route and grades the English by content-word recall (`src/probeTranslation.ts`); the recorded gato/mesa substitutions fail it |
| Limit   | cannot catch a wrong translation of other speech; wire a consumer to this verb only after checking it against speech you understand                                                                        |

Agentic cost is read from each CLI's own envelope, and each shape was
captured from a real run rather than guessed -- claude's `total_cost_usd`,
opencode's `part.cost`, cursor's camelCase tokens. A new agent means capturing
its envelope the same way; `envelopeUsage`/`opencodeUsage` in `src/agents.ts`
name what is read.

Shipped images are migrated from the fleet (gfx1151, ROCm/Vulkan, never CUDA),
never invented.

## Ownership

engined owns the engine, upstream, model, route and chain tables, secret and
address resolution, chain order and fallback, OpenAI `model` dispatch, llama.cpp
occupancy, container lifecycle, the spec directories, invocation of every kind
(including the read-only launch of `agentic-cli`), and provenance. Consumers own
prompts, context, output parsing, Comfy graphs, which chain to send, and writing
to disk what an agent returned. If changing a feature's prompt needs an engined
change, the line is drawn wrong.

A missing weights file is reported with its fix; `POST /engined/v1/engines/<id>/obtain`
runs the spec's `[[artifact]]` commands only on request. A consumer that needs
other weights fetches them into the engine's `models_dir`.
No stub adapter and no mocks: every trap here was tool behaviour, which a fake
does not reproduce.

## Config vs spec

`config.example.toml` is the committed reference — kept honest by
`src/config-example.test.ts` calling `loadConfig()`. Update it in the same
change as `src/config.ts` or any `spec.toml` drift.

An engine engined **launches** is `engines/<id>/` (`spec.toml`, Dockerfile,
mounted files). `config.toml` names it and supplies install-specific values.
An engine has no address of its own — a remote-address engine names its
`[[upstream]]` instead, which carries `base_url`, `secret`, `egress`.

`chatterbox-en` and `chatterbox-multi` stay separate images by operator
decision: one image failing to build never blocks the other's launch. They
build from one wrapper, `engines/chatterbox-shared/chatterbox_app.py`, and one
`engines/chatterbox-shared/Dockerfile`; each `app.py` supplies only its own
checkpoint and `generate()` call, each `build-args` only the port to serve, and
each `weights.sha256` the files its checkpoint loads.

`whisper` also runs a wrapper, `engines/whisper/whisper_app.py`, but it is
bind-mounted through `{spec_dir}` rather than baked: it is PID 1, proxies the
OpenAI verb to whisper-server on loopback, and adds the streaming route
whisper-server has no handler for. Editing it needs a container restart, never
an image rebuild.

A build's context is the spec's own directory, so a file two images share is
in neither context. Three files in a spec dir declare what its build needs, all
read generically by `src/dockerArgs.ts` and appended to the `docker build` a
missing image names as its fix -- which stays one runnable command:

- `build-contexts`: `name=path` lines, path relative to the spec dir, emitted
  as `--build-context` and read by the Dockerfile with `COPY --from=<name>`.
- `build-args`: `name=value` lines, emitted as `--build-arg`, which is how one
  Dockerfile produces two distinct images from two separate builds.
- `dockerfile-path`: the recipe to build, relative to the spec dir, when it is
  not the spec dir's own `Dockerfile`. It is `-f`, read off the filesystem
  rather than out of the context -- a symlink in the spec dir does not work,
  buildkit refuses to follow one out of the context.

Each image still builds from its own context and reads nothing of the other's.

`engines/torch/` is not an engine. It holds one torch lock per backend and the
script that strips kernels for GPUs other than gfx1151, and every torch image
reads it as its `torch` context. Their `torch-venv` stages are the same text,
which is the only reason docker stores the venv once; `src/enginePins.test.ts`
fails when one drifts.

Spec-shipped details that fail silently when dropped (Comfy preview method,
kokoro entrypoint, whisper `--inference-path`, an agent's `agent` id) belong
in spec, not operator config. Tunables go in `[engine.args]` / `[route.args]`;
engined's closed key sets are `ENGINE_KEYS`/`UPSTREAM_KEYS`/`MODEL_KEYS`/
`ROUTE_KEYS`/`CHAIN_KEYS`/`POTLUCK_KEYS`/`CONFIGSVC_KEYS` in `src/configKeys.ts`. Precedence: **route beats
engine, config beats spec, floor beats everything.** On remotes,
`[engine.args]` are wire parameters — see `src/upstream.ts`.

`[[model]]` rows are optional capability declarations only; `filename`,
`role` and `keep_resident` live on `[[route]]`, which pairs an engine with an
upstream and, where one applies, a model.

| Entry                          | Required                                                            | Absent by construction |
| ------------------------------ | ------------------------------------------------------------------- | ---------------------- |
| `[[route]]` on llama           | `engine`, `upstream`, `model`, `filename`, `role`                   | —                      |
| `[[route]]` on agentic         | `engine`                                                            | `filename`, `role`     |
| `[[engine]]`, every kind       | `id`                                                                | —                      |
| `[[upstream]]`, remote address | `id`, `egress`; a missing `base_url` parses and refuses at dispatch | —                      |

Origin check, browser callers, and why `cursor-agent` has no reach-back
channel -- nothing can thread a door URL into its launch:
[docs/security-model.md](docs/security-model.md).

## Invariants

**The door and the Cursor listener serve every interface.** Only the config UI
is loopback by default (`[configsvc] host`). Restricting who reaches the door is
the operator's job, with a firewall, tunnel or authenticating proxy; never bind
it to loopback. A LAN caller reaches it by IP or by a name in `allowed_hosts`;
any other DNS name in `Host` is refused (DNS rebinding).

**No port is written down for anything engined starts** except the door and a
remote `base_url`. Host ports come from Docker; container side from `EXPOSE`.

**One comfy prompt is in a container at a time.** `POST /prompt` holds until
the container's queue drains (`src/comfyProxy.ts`), which is the whole reason
`POST /cancel` may send comfy's unscoped `/interrupt`: with nothing queued
behind the running job, an interrupt cannot stop a successor. Removing the gate
silently reopens that race, and the reply a caller gets stops being provable.

**An agentic call cannot change a worktree or read the operator's home.**

|                |                                                                                                                                              |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| Sandbox        | every agent runs under `bwrap` (`src/sandbox.ts`)                                                                                            |
| Visible        | workdir, a worktree's git dir, the binary, Bun's cache, the launch's own HOME                                                                |
| Home           | masked; a login is copied into that HOME, never mounted                                                                                      |
| Still readable | paths outside the home and the child's own environment, except a provider key, which never enters a child                                    |
| Key            | a routed claude dials a keyless door route that adds the key (`src/launchUpstream.ts`)                                                       |
| Network        | internet under `pasta`, not the host's loopback services or abstract sockets                                                                 |
| Refuse         | no `bwrap` or no `pasta` refuses the call                                                                                                    |
| Unproven live  | a claude route on the `moonshot` (Kimi, `x-api-key`) upstream answering through that route; only the Bearer `openrouter-anthropic` shape has |

**claude and cursor also carry an argv floor** (`src/agents.ts`); opencode has
no such flag and its own config is overridable from any ancestor of the
workdir. Adding an agent means adding its launch, its stdout parser, any login
file it carries in, and the probe that re-proves its floor on every new pin.

**No door logs a prompt.** The provenance line is the only per-call record and
carries no request content; the stderr of a child running a caller's prompt is
dropped, never forwarded. See [docs/security-model.md](docs/security-model.md).

**The unit's read-only sandbox does not survive docker.** `docker run` writes as
root; docker-group access is root-equivalent. A `spec_dir` override is a
privilege decision — spec is trusted code. See `scripts/engined.service.in`.

**The door uses `Bun.serve`'s `fetch`, never declarative `routes`.** `fetch` has
no pre-route hook under `routes`, so the Origin/Host check in `createDoor` would
have to wrap every route and a missed wrapper would skip it; and `routes` has no
offline matcher, so the socket-free `door.fetch(new Request(...))` tests would
become network round-trips.

**An engine improvement reaches every consumer; a consumer's does not.** engined
is a shared door, so a latency or quality floor inside an engine is paid by
every consumer at once -- whichever one happens to measure it first. Weigh
engine-side work against that whole set, not against the one caller that
reported it: a gain too small to matter for a single consumer is worth taking
when all of them bank it. Fix the floor in the engine
rather than working around it in each caller.

When suggesting features for an engined consumer (e.g. engined-vscode), include ones engined does not support yet and pair each with the engine change it needs; a missing door capability is a reason to extend engined, not to drop the idea.

Before committing: `gate` (`gate --list` shows the steps).
`bun run ci` runs the four bun tasks through turbo, which keys each
on its own inputs -- a docs-only change replays them from cache.

maitre and earshot already run on engined: check a change to a verb they use against them.

## Install

The only install is the user unit from `scripts/install.sh`: it rebundles from HEAD and restarts, so rerunning it is the update. `systemctl --user reload engined` re-reads config. `commit` on `GET /engined/v1/engines` reports the running build; it matches HEAD after a deploy.

## Gate

`gate --list` shows the steps `gate` auto-detects from CI; only CI's bubblewrap install and `test:local` are not local. `bun test src --parallel=8 --randomize` overlaps the suite's idle timer waits, and
`cursorModels.test.ts` is self-contained so randomised order does not collide on ports, dirs or env.
