# HTTP API

TCP on **`29200`** on every interface, both families (`listen_port` overrides).
No authentication, no tenancy, no TLS: put a proxy with its own auth in front
to restrict who reaches it.

Every request is origin-checked first, reads included: any `Origin` (including
`"null"`) or a `Sec-Fetch-Site` other than `none` is refused. A request with
neither header is served, which covers every CLI and server consumer. See
[security-model.md](security-model.md).

## Routes

| Route                                     | Method    | Answered by                                                                                                   |
| ----------------------------------------- | --------- | ------------------------------------------------------------------------------------------------------------- |
| `/openai/v1/chat/completions`             | POST      | `openai-http`, `agentic-cli`                                                                                  |
| `/openai/v1/completions`                  | POST      | `llama`, only a route declaring `fim`; see [Fill-in-the-middle](#fill-in-the-middle)                          |
| `/openai/v1/embeddings`                   | POST      | `openai-http`                                                                                                 |
| `/openai/v1/rerank`                       | POST      | `openai-http`; see [Rerank](#rerank)                                                                          |
| `/openai/v1/audio/speech`                 | POST      | `tts`; see [Speech](#speech)                                                                                  |
| `/openai/v1/audio/transcriptions`         | POST      | `stt`; see [Transcriptions](#transcriptions)                                                                  |
| `/openai/v1/audio/translations`           | POST      | `stt`, only a route with `translate = true`; see [Translations](#translations)                                |
| `/openai/v1/images/generations`           | POST      | `comfy`; see [Images](#images)                                                                                |
| `/openai/v1/images/edits`                 | POST      | `comfy`; see [Editing an image](#editing-an-image)                                                            |
| `/openai/v1/models`                       | GET       | every dispatchable address, one row each; see [Choosing a model](#choosing-a-model)                           |
| `/openai/v1/models/{id}`                  | GET       | that address's row, or 404; `{id}` is URL-encoded (`@%2Fllama%2Fornith`)                                      |
| `/engined/v1/audio/voices`                | POST      | stores a voice-clone reference; see [Cloning a voice](#cloning-a-voice)                                       |
| `/engined/v1/images/:id`                  | GET       | a render stored for `response_format: "url"`; see [Images](#images)                                           |
| `/engined/v1/engines`                     | GET       | engine list, state, and the fix for anything unavailable                                                      |
| `/engined/v1/start`                       | POST      | warms the route(s) an address or chain name resolves to                                                       |
| `/engined/v1/probes`                      | POST      | `engined --probe` posts its verdicts; see [Probe verdicts](#probe-verdicts)                                   |
| `/engined/v1/tokenize`                    | POST      | vocab-only token count; see [Vocab-only tokenize](#vocab-only-tokenize)                                       |
| `/engined/v1/detokenize`                  | POST      | the inverse of `tokenize`; same section                                                                       |
| `/engined/v1/engines/:id/stop`            | POST      | stops one engine now rather than waiting out idle-stop                                                        |
| `/engined/v1/engines/:id/release`         | POST      | drops weights, leaves the container up (below)                                                                |
| `/engined/v1/engines/:id/hold`            | POST      | stops the engine and keeps it stopped (below)                                                                 |
| `/engined/v1/engines/:id/unhold`          | POST      | ends a hold early                                                                                             |
| `/engined/v1/engines/:id/obtain`          | POST      | fetches missing spec `[[artifact]]` files (below)                                                             |
| `/engined/v1/engines/:id/logs`            | GET       | `docker logs --tail` for a container-backed engine (below)                                                    |
| `/engined/v1/engines/:id/resources`       | GET       | what a running container holds, read from inside it                                                           |
| `/engined/v1/engines/events`              | GET       | SSE: a snapshot, then every engine state change; frames carry the same `roles[]` as `GET /engined/v1/engines` |
| `/engined/v1/upstreams/:id/refresh`       | POST      | fetches that upstream's provider `/models` list now and caches it                                             |
| `/engined/v1/comfy/:engine/:upstream/...` | GET, POST | mediated Comfy proxy; see [Comfy](#comfy)                                                                     |
| `/engined/v1/usage?days=N`                | GET       | per-day, per-route call totals; see [Usage](#usage)                                                           |

`/openai/v1/` is the OpenAI-compatible surface and `/engined/v1/` this door's
own. `/anthropic/v1/messages` and `messages/count_tokens`, and
`/openai/v1/responses`, are chat-role verbs: proxied through the llama role
lease to llama-server's `/v1/messages` and `/v1/responses`, or forwarded to a
remote upstream (an `anthropic` wire also gets `anthropic-version`). Chains,
provenance and streamed usage behave as chat; `count_tokens` is not chainable
and records no usage. An unclaimed prefix 404s.

- `release`: Comfy frees its memory. A llama engine unloads the resident model
  of every role no lease holds (`?model=` narrows it) and answers `409` while a
  lease holds one. Other kinds have no release.
- `hold`: `?seconds=` (default 1800, max 3600) is a TTL, not a lock: a holder
  that dies releases it by lapsing, and re-holding extends. A start refuses
  while a hold stands.
- `obtain`: SSE `step` / `line` / `exit`. 404 when the spec declares no
  artifacts, 409 while one is already running.
- `logs`: `?follow=true` answers SSE instead: `line` events (`{stream, line}`),
  then `exit`; the child is killed when the caller hangs up.
- `probes`: an address no route answers for is a 400 and records nothing.
- `/engined/v1/engines/:id/tokenize` and `/engined/v1/engines/:id/apply-template` proxy to the named
  llama engine. With no chat model resident, the door warms the engine's local
  chat route (`keep_resident` when pinned) and injects that model where the body
  omits one. Any non-llama engine id is a 400 naming it unknown.

### Transcriptions

`language`, `response_format` and `prompt` are forwarded to the engine. With no
`language`, a local whisper route is sent `language=auto` (whisper-server's own
default is English). `prompt` is whisper's initial prompt: vocabulary the
caller expects, the only lever on a proper noun the model has never seen. The
remote STT dialect has no equivalent, so it is dropped there.

`stream=true` as a form field answers NDJSON: one
`{"phase":"segment","text","start","end"}` frame per decoded segment, then a
terminal `{"phase":"done","text"}` with the whole transcript, or
`{"phase":"error","detail"}`. Hanging up mid-body stops the decode.
`response_format` `srt`/`vtt`/`text` alongside `stream` is a 400, and the
remote STT dialect refuses to stream.

A multipart part is readable only once the next boundary arrives, so a form
upload is held whole before the engine sees it. To stream a recording still
being made, send the audio as the request body with `?stream=true`:

```sh
record | curl -sN --no-buffer -X POST -T - -H 'Content-Type: audio/wav' \
  'http://127.0.0.1:29200/openai/v1/audio/transcriptions?stream=true&model=@/whisper/medium.en'
```

Use `-T -`, not `--data-binary @-`, which reads all of stdin before sending.
`model`, `language`, `prompt` and `response_format` ride in the query string and
the reply is the same NDJSON. The engine decodes what has arrived: for a 20.09 s
recording fed in realtime the first frame lands at 4.59 s, against 0.95 s
_after_ upload for a form. Sub-second uploads gain nothing, and a body that is
not a WAV has no sample boundaries, so it streams no intermediate frames.

`segment` frames on a live body are provisional: each pass holds back the
phrase its window cut in half. `done` is not: it is the buffered verb's own
answer to the completed upload, byte-identical to a buffered transcript.

### Cloning a voice

A cloning `tts` engine (both chatterbox images) conditions on a reference
recording, and a container reads only what the door mounted into it, so the
reference is uploaded, never named:

```sh
curl -F file=@reference.wav http://127.0.0.1:29200/engined/v1/audio/voices
{"voice":"vc_cef8305b2eb7c0bf8766de6b1f5d0fab.wav","bytes":176684}
```

Send that `voice` on `POST /openai/v1/audio/speech`. A `vc_` string the door
did not issue is a 400. A `voice` that is not a handle (a voice name, a path
baked into an engine image) is forwarded untouched, so an engine that cannot
resolve it answers 502 naming the path.

The store keeps the 64 least-recently-used references, 16 MB each at most; a
handle that fell off is refused and re-uploading issues a new one.

| Status | When                                                                                            |
| ------ | ----------------------------------------------------------------------------------------------- |
| 413    | an upload past its verb's ceiling (voice, recording, image-edit `image`, comfy `/upload/image`) |
| 400    | a body that is not the multipart form that verb reads                                           |

The 413 is on `Content-Length` when declared; otherwise bytes are counted as
they arrive and a chunked upload that reaches the cap is refused unbuffered.

## Cursor door

`cursor_port` (default 29201) is a second cleartext listener for the Cursor
protocol. `/aiserver.*` rides on `listen_port`. `/agent.v1.*`, in particular
`/agent.v1.AgentService/Run`, is the HTTP/2 turn stream and is served on
`cursor_port`. cursor-agent picks those with ALPN, so a TLS terminator has to
sit in front: the shipped `engined-tls` container runs `Caddyfile.cursor` at
`engined.localhost:29443` and splits the two backends. Caddy mints an internal
CA; point `NODE_EXTRA_CA_CERTS` at the root under the state directory
(`…/caddy/caddy/pki/authorities/local/root.crt`). The Caddyfile backend ports
must match `listen_port` and `cursor_port`. See
[security-model.md § Anyone who reaches the door](security-model.md#anyone-who-reaches-the-door-has-all-of-it).

## Error bodies

Every JSON error on `/openai/v1/*` and `/engined/v1/*` is OpenAI's object:

```json
{ "error": { "message": "...", "type": "invalid_request_error", "param": null, "code": null } }
```

`type` follows the status: `invalid_request_error` for other 4xx,
`authentication_error` 401, `insufficient_quota` 402, `permission_error` 403,
`not_found_error` 404, `rate_limit_error` 429, `server_error` 5xx. `param` and
`code` are always null. A chain that stops without an answer keeps `attempts`
beside `error`.

A JSON body, a comfy `POST /prompt` included, is capped at 32 MiB, counted as
bytes arrive: a larger `Content-Length`, or a chunked body that reaches the cap,
is 413 `JSON body too large`. A body that is not a JSON object is 400
`invalid JSON body`; an upload the caller abandons is 400 `request body could
not be read`. Multipart caps are in the table under
[Cloning a voice](#cloning-a-voice).

## Choosing a model

An address always names a route, never a bare engine or a bare model id. An
absent or empty `model` is a 400, not a default: a request that has not said
where a prompt runs has not said whether it may leave the machine. `model`
takes one of four spellings:

| Form                      | Example                            | Meaning                                                                                                                                |
| ------------------------- | ---------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `@/model`                 | `@/ornith`                         | highest-preference route offering that model: local, `lan`, `remote`, then declaration order; never walks on failure (write a chain)   |
| `@/engine/model`          | `@/llama/ornith`                   | upstream by the engine's trait: ambient for `optional`, `local` for `self`, the single upstream for `required` (an error with several) |
| `@/engine/upstream/model` | `@/llama/local/ornith`             | fully explicit                                                                                                                         |
| `@/engine/upstream`       | `@/comfy/local`                    | a modelless engine; its only form, and a third segment is a parse error                                                                |
| chain name                | `chain-private`, `@/chain-private` | an ordered fallback list for chat, speech and transcription; both spellings are the same chain                                         |

A bare model or engine id without `@/` resolves only as a chain name; anything
else is a 400 naming it unknown. When a segment is both a chain id and a route
model id, the chain wins. A chain hop is any address above or `@/<chain-id>`,
which inserts that chain's hops; a cycle is a parse error and a disabled chain
contributes nothing.

The `@/` prefix keeps the namespace unambiguous: a Hugging Face id and a GGUF
filename are already `org/model`, and a route's `wire_model` (the id sent to the
upstream) can itself contain a slash.

### What a claude agentic route honours beyond prose

Only a claude agentic route (never cursor) takes these; elsewhere
a request carrying one is a `400` (a `502` inside a chain, so a later hop can
answer):

- `reasoning_effort` becomes `--effort`; a level the route's
  `capabilities.reasoning` does not list is a `400`.
- `response_format: {"type":"json_schema","json_schema":{"schema":{...}}}`
  becomes `--json-schema`, and the validated object is `message.content` (JSON
  text). The row says so with `capabilities.json_schema: true`. `json_object`
  stays refused.
- `image_url` parts that are `data:image/(png|jpeg|gif|webp);base64,` URLs reach
  claude as base64 image blocks on stdin; nothing is written to the workdir. A
  remote image URL, or any image on a research call, is refused. A
  cursor row does not list `image` in `capabilities.input`.

Agentic calls require `"workdir": "<existing directory>"`. `"research": true`
gives claude web search without file tools (default `false`; agents without
that floor refuse it).

### Cursor's reasoning ladder

`@/cursor/<base>` collapses Cursor's flat catalog (one id per reasoning depth
and priority tier, e.g. `claude-sonnet-5-thinking-high`) onto one row per base.
`capabilities.reasoning` lists the effort words the base offers. `reasoning_effort` and
`service_tier` in the body pick the real id, walking to the nearest offered
depth; `service_tier: "priority"` selects the `-fast` sibling at that depth.

Where a plain and a `-thinking` sibling share an effort word, the row carries
`capabilities.thinking: true` and the body's `thinking: true`/`false` picks
between them. That field is engined's own extension; Cursor's API has none.
Absent, the plain sibling collapses onto reasoning level `none`, reachable only
when no effort is asked for, and only its lowest-effort variant stays
addressable there.

### Wildcard and discovered models

A remote `openai-http` route with `model = "*"` expands from that provider's
`/models` list, minus ids the upstream's `exclude_models` matches (those 404).
A provider id becomes an address segment by replacing `/` with `%2F`; the
reverse is the hop's `wire_model`. `@/engine/*` is a 400. A declared alias
claiming the same `wire_model` is listed once, as the alias. Empty or expired
inventory adds no rows. `capabilities[]` in `GET /engined/v1/engines` stays the
declared routes; expansion lives only on the models menu.

`GET /engined/v1/engines` also carries `discovery`, keyed by `claude` and
`cursor` when enabled: `{fetched_at, models, last_error?, findings}`.

- `fetched_at`: ISO time the list in use was fetched.
- `last_error`: present while the latest refresh failed (the previous list keeps
  serving); clears on success. A provider silent for 30 s counts as failed.
- `findings`: declared routes discovery makes redundant (`duplicate`) or stale
  (`retired`: the provider no longer lists the model), each with `route` and a
  literal `fix`.

`engined --probe` prints findings as passing lines, and `--json` includes the
same `discovery` object.

### Probe verdicts

`engined --probe` posts its translation and rerank verdicts to
`POST /engined/v1/probes`; the door keeps the latest per address in memory until
restart. An address nothing has probed carries no field, and absent is never a
pass.

- `GET /engined/v1/engines`: each engine has `probes?: [{address, kind, quality, detail, at}]`.
  `kind` is `"translation"` or `"rerank"`, `quality` the verdict, `detail` the
  probe's line, `at` an ISO-8601 instant. A running engine can fail a probe with
  `last_error` unset, so show a `quality: false` entry beside it.
- `GET /openai/v1/models`: a row has `probe?: {kind, quality, detail, at}`,
  shaped to pass into `refuseTranslate(translate, probe)`. A route no probe has
  reached has none, and a translate request against it stays refused.

The translation probe has two halves: an English-only transcription route must
refuse `/translations`; a `translate = true` route is sent a 2.5 s synthesised
Spanish clip ("El gato negro duerme en la mesa de madera") and its English is
graded against "the black cat sleeps on the wooden table" by content-word recall
(stopwords removed, multiset match, no stemming). `quality` is true at recall
0.6 or above; `detail` carries the score and the reply. One clip catches the
recorded "gato" to "man" failure and says nothing about other speech.

### The models menu

`GET /openai/v1/models` answers the OpenAI `{"object":"list","data":[...]}`
envelope with one row per address:
`{id, engine, upstream, model, display_name, egress, streaming, tools, serves, role, vision, state, capabilities}`,
plus `hops` and `declared_hops` on every chain and `unavailable_hops` on a chain
with any.

- `display_name`: only when the route declared one; never on a chain.
- `default: true`: the one route per `claude` or `cursor` engine a client should
  preselect (the engine's `default_model`, else the newest Sonnet or Cursor's
  default); other rows omit it. Those engines' routes come from the provider's
  model list as well as config.
- `streaming`: the engine spec's answer unless the route declares one.
- `serves`: the route's own, not its engine's. A role that claims a path
  answers only that path (`embedding` answers `/openai/v1/embeddings`, `rerank`
  `/openai/v1/rerank`), a role claiming none answers everything unclaimed, and
  a route with no role serves whatever its engine serves. So `@/llama/embed` is
  never offered as chat, and a chat request to it is a 400. Each
  `capabilities[]` entry in `GET /engined/v1/engines` carries the same `serves`.
- `role`: the route's inference role, absent when none is declared and on chain
  rows. It is the only field that tells a vision address from a chat one (both
  serve chat completions). Also on each `capabilities[]` entry.
- `vision`: on vision rows only. `"describe"` reads a scene back in prose,
  `"read"` recognises printed characters. Both serve the same path and declare
  the same capabilities, so this is what a consumer picks on; see
  [configuration.md](configuration.md).
- `translate: true`: the route opted into [Translations](#translations).
- `capabilities.context_in`: the route's declared value; for an undeclared local
  llama route, derived from the launcher's `ctx-size`/`parallel`/`kv-unified`
  merge (`ctx-size` divided across `parallel`'s slots unless `kv-unified` or a
  non-splitting `parallel` gives every slot the whole pool); for a wildcard
  route, the window its provider's `/models` row states (`context_length`,
  `context_window`, `max_context_length`, `max_model_len` or
  `max_input_tokens`); for a remote OpenAI, DeepSeek or Gemini route stating
  none, the published window for known families (`src/knownContext.ts`).
  Absent otherwise.

On a chain row:

- `engine`, `upstream`, `model` and `egress` are absent (no single hop answers
  for all). `streaming` and `capabilities` come from the first hop, the one a
  request starts on, except `context_in`/`context_out`, which are the
  **minimum** across hops: the window every hop can honour.
- `hops` is the expanded leaf addresses in order, present on exactly the chain
  rows, so its presence also tells a chain from a route.
- `declared_hops` is the hop strings as the operator wrote them, nested
  `@/<chain-id>` included; it equals `hops` when every hop was already a route.
  A disabled chain is omitted entirely.
- `state` answers "can I send this a request", not "is every hop healthy": it
  is the first hop that can answer, so `installed` means _some_ hop can,
  possibly not the first.
- `unavailable_hops` lists the hops that cannot answer, each for the reason a
  direct row would give (engine not installed, upstream address or secret
  unresolved). Absent when every hop can answer and on non-chain rows. When it
  lists every hop, `state` is `unavailable`.

### Vision bridge

A `role = "chat"` route may declare `vision_bridge`, the address of a
`role = "vision"` route on the same box. When a chat request carries an OpenAI
image part (`image_url` with a `data:` URI or an `http(s)://` one), engined
bridges it before dispatching the rewritten request:

1. Each image goes to the bridge address first, one image per request, at low
   temperature, `max_tokens` around 512, with a fixed instruction to transcribe
   visible text verbatim and then describe the image concisely.
2. The image part is replaced, in order, with a text part `[Image N: <caption>]`.

The models row for such a route reports `capabilities.input` including `"image"`
and a `vision_bridge` field naming the bridge address. A bridge call that fails
or is unavailable refuses the whole request with the door's normal 4xx/5xx
naming the bridge and image index; an image is never silently dropped. Bridge
attempts (route, ok, duration, token usage) ride on the provenance line as
`vision_bridge`; the caption text is never logged.

## Chains

A chain is an ordered list a consumer names instead of one model. It advances
on a 5xx, an empty body, or a 401/402/403/429 (credential- and rate-shaped, not
the caller's fault). Every other 4xx stops the chain.

Chains serve `/chat/completions`, `/audio/speech` and `/audio/transcriptions`.
Embeddings do not: a vector from a second engine is not comparable with the
first's. Hops are not pre-checked against the endpoint: a hop that does not
serve it fails as itself and the next is tried, so a chat chain posted to
`/audio/speech` returns each hop's own reason. A chain across audio engines
records one provenance line carrying every hop, as a chat chain does.

**A recording streamed as the request body cannot use a chain**: the first hop
consumes it, so a second would transcribe silence while reporting success. It is
a 400 naming the fix: send a multipart upload, whose bytes can be replayed. A
buffered transcription and every speech request chain normally.

A hop may leave the machine; provenance is why that is allowed, since a hop that
cannot say which engine answered is not auditable.

## Answering-route headers

Every content verb (chat completions, completions, embeddings, rerank, speech,
transcriptions, translations, image generations and edits) answers with the
facts provenance writes to journald:

| Header               | Carries                                                                                                                                  |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `x-engined-route`    | answering address: `@/<engine>/<model>`, or three segments if the route carries its own upstream                                         |
| `x-engined-upstream` | that route's resolved `[[upstream]]` id, or `local`; absent for an ambient route                                                         |
| `x-engined-egress`   | that route's `egress`                                                                                                                    |
| `x-engined-chain`    | the chain the caller addressed; absent when it named a route                                                                             |
| `x-engined-cost-usd` | the cost the answering hop reported, in dollars; only agentic CLIs report one                                                            |
| `x-engined-queue-ms` | ms waited for a local llama role lease once the container was up; `0` when the role was resident; local llama routes only, chat included |
| `x-engined-start-ms` | ms this call spent launching a downed llama container; only on the call that launched it                                                 |

`x-engined-queue-ms` excludes a cold container start, which shows only in total
latency. For a chain the headers name the hop that answered. For a streamed
reply they are set before the body and name the streaming hop. They carry no
request or response content, and are absent where no route answered (exhausted
chain, refusal before dispatch, egress ceiling leaving no hop).

An agentic hop's cost is known only when its process exits, after a streamed
reply's headers went out. That reply's final SSE chunk carries it instead as an
`engined` object beside `choices`:
`{"id":"...","object":"chat.completion.chunk","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"engined":{"cost_usd":0.0123}}`.
Absent under the same rule as the header.

A streamed reply from a local llama route (chat or completions) that the caller
stops reading is cut after `stream_stall_seconds` (default 60,
[configuration.md](configuration.md)): the stream ends in an error, the slot is
released, and provenance records `client stalled`. The clock runs only while
output the door holds sits unread, and only once the socket buffer (a few MB) is
full, so slow model loads, long prompts and slow tokens never trip it. Comfy,
images, speech, transcription and agentic runs are not subject to it.

## Engine state

`GET /engined/v1/engines` is the whole operator surface. Each engine reports
`state` and, when it cannot run, `unavailable` plus the literal command that
fixes it: `docker pull …`, `docker build …`, or a `secret-tool store` line.
There is no `private_url`: where a managed container listens is never a
caller's business (see [Comfy](#comfy)).

A running engine reports `superseded` when its container started under a config
generation `reload` has since replaced; the value is the literal call that
brings it forward. Nothing acts on it automatically, since a restart reloads
whatever the engine had resident. It is absent on anything not running and on
an engine on the current config.

The response carries a `contract` number, bumped when a field is **removed**, a
state renamed, or a route's meaning altered, never for an added field.

A running engine also reports:

- `active_leases`: the requests holding it open. Audio engines serialize on one
  process-wide lock, so this is how a second caller's wait becomes visible.
- `held_until`: ISO-8601 instant a hold lapses; omitted once ended.
- `idle_until`: ISO-8601 instant of the armed idle-stop; omitted when the timer
  is cancelled, a lease is held, or the engine is not running. A failed stop
  that re-arms reports the new instant.
- `streaming`: whether it can serve a streamed request (chunked audio from a
  `tts` app, per-segment frames from `whisper`, SSE from `openai-http`, deltas
  from an agent CLI), declared in the spec's `spec.toml` ([engines.md](engines.md))
  and overridable per route. Read it rather than hardcoding engine ids.
  `comfy` and remote-address TTS/STT report `false`.

An engine, upstream, route or chain with `disable = true`
([configuration.md](configuration.md#turning-something-off)) is listed with
`disabled: true` and `state: "unavailable"`, without any probing; its `fix` is
the config edit that re-enables it. An address naming a disabled engine is a 400
on `POST /engined/v1/start` and every dispatch endpoint, and the models menu
omits it.

### What an engine can take

Four optional fields, each absent when engined does not know the value. Absent
is never zero, "unlimited" or "none".

- `max_concurrent` (`comfy`, `tts`, local `openai-http`): integer, requests that
  run at once while the rest wait. `comfy` and `tts` are 1 (the submission gate;
  the lock every shipped TTS server holds around synthesis). A local llama engine
  reports its most generous route's `parallel` (a route's key beats the
  engine's; `-1` or unset is llama.cpp's four slots). Absent for a remote
  `openai-http` engine, a spec-less `tts` engine, `stt`, an agent CLI, and a
  llama engine with no enabled route.
- `languages` (`tts`): BCP-47 codes, verbatim from the engine's `languages` in
  [config.toml](configuration.md). Absent when none is declared.
- `output` (`comfy`): `["image"]`, `["video"]` or both: `image` when ComfyUI has
  a `SaveImage` node, `video` for `SaveVideo` or `VHS_VideoCombine`.
- `checkpoints` (`comfy`): `{image: [...], video: [...]}`, the sorted names
  `CheckpointLoaderSimple` and `UNETLoader` list. The split is by file name: a
  name containing `wan`, `ltx`, `ltxv`, `svd`, `mochi`, `cogvideo`, `animatediff`
  or `video` as a word is `video`, the rest `image`. It is a best reading; check a
  model that matters.

`output` and `checkpoints` are absent when comfy is not running or has not yet
answered (the first poll after a start, within 15 s). The listing never starts
or waits on comfy: they come from a cache its queue poll refills while it runs
(at most every five minutes) and are dropped when it stops.

### Speech

`POST /openai/v1/audio/speech` takes `voice`, `speed` and `instructions` and
passes them under the engine's own names; any other field is forwarded
untouched. It buffers by default and returns a complete `audio/wav`.

`"stream": true` returns `audio/L16; rate=<engine's rate>; channels=1`: signed
16-bit little-endian mono, forwarded as each piece is synthesized. **Read the
rate off the reply's content type**: kokoro is 24000 and piper's voice 22050,
and assuming one plays the other 8.8% fast and sharp. A mid-stream failure ends
the stream, so the caller hears short audio.

`"stream": "ndjson"` returns the engine's own frames with synthesis progress.
Each `chunk` frame carries `words`: `{text, start, end}` in seconds from the
start of the utterance. Every shipped engine reports them (kokoro and piper from
their phoneme timings, chatterbox by forced alignment).

Only an engine that implements chunking can stream: kokoro and piper do;
chatterbox-multi and chatterbox-en do not, and a streamed request to them gets a
502 saying the engine streamed no audio, sent before any header is committed.
Check `streaming` on the engine rather than hardcoding this.

How much streaming buys depends on the text. Kokoro splits on newlines, not
sentences: newline-separated lines stream as separate chunks, while one
multi-sentence paragraph is one chunk and streams no earlier than buffering. A
caller wanting early audio should newline-separate its text. Piper splits on
sentences itself.

### Agentic streaming

An agentic hop with `"stream": true` sends one `chat.completion.chunk` per text
delta the CLI prints, a terminal chunk with `finish_reason: "stop"`, then
`data: [DONE]`. The stream is committed only once the CLI has printed answer
text: a refusal before that (missing `workdir`, failed floor or secret, an
envelope failing before its first delta) is a plain status, and a CLI failing
after its first delta ends the stream with an error rather than a stop.

### Starting an engine

`POST /engined/v1/start` takes `{ "model": "<address or chain name>" }`; an
engine id is not a place, so there is no per-engine sibling. A chain name warms
its first hop only. A bare `@/<model>` warms every route offering that model;
two- and three-segment forms warm exactly one.

Rows are `{address, engine, upstream, state, started, keep_until?, fix?}`, never
a `url`: reaching an engine is a separate request to the door, by address.
`started` is `true` only when this call launched the engine, so a caller polling
"is it warming" reads it instead of looping on `/openai/v1/models`.

`keep_for_seconds` (optional, at least 1, capped at the 3600 hold ceiling) defers
idle-stop for each running local engine the address resolves to until that many
seconds from now, and the row carries `keep_until` (ISO instant). A later call
extends and a shorter one never shortens it. It holds one lease, so idle-stop
re-arms from `idle_stop_seconds` once the instant passes.

On a llama route this loads the named GGUF so the first real request skips the
cold load. The warm goes through the ordinary lease, so it cannot jump the queue
or hold a role against anyone; it is released at once. It is a head start, not
a pin: `keep_resident` ([configuration.md](configuration.md)) makes residency
survive.

### Llama roles

A llama engine reports `roles`, one entry per role doing something:
`{ role, active, waiting, model? }`.

- `active`: loaded requests on that role; `active_leases` counts the whole
  container instead.
- `waiting`: requests queued behind a resident model that must be swapped out.
  It separates "the model is still loading" from "three requests are ahead of
  you", which `state` cannot.
- `model`: the resident GGUF id when `active` > 0 (even with waiters); the
  head-of-queue id when `active` is 0 and `waiting` > 0.
- A role with nothing running and nothing queued is omitted; a kind with no
  roles carries no `roles`.

### Vocab-only tokenize

`POST /engined/v1/tokenize` takes `{ "model": "@/engine/model", "content": "<text>" }`
and answers `{ "tokens": <count> }`, read straight off the route's GGUF vocab
without starting the engine or loading weights. Use it instead of
`/engined/v1/engines/:id/tokenize`, which proxies to llama-server, which in
router mode must load the model to answer.

It works for a local route whose GGUF uses byte-level BPE
(`tokenizer.ggml.model = "gpt2"`) with a pretokenizer this door can split:
`qwen2`, `qwen35` and `gpt2`, read from `tokenizer.ggml.pre`. Such a route
advertises `/engined/v1/tokenize` and `/engined/v1/detokenize` in its models
row `serves`. Any other route (remote, non-BPE vocab, unrecognized
pretokenizer) is a 400 naming why.

`POST /engined/v1/detokenize` takes `{ "model": "@/engine/model", "tokens": [<id>, ...] }`
and answers `{ "content": "<text>" }`: the byte-decoded join of the pieces,
which may differ from the original `content` (leading spaces, special tokens).

Either verb answers 413 past 4 Mi: `content` longer than 4 Mi characters, more than 4 Mi
ids, or ids whose text would be longer than 4 Mi characters.

The count adds no BOS/EOS (as llama-server's `/tokenize` with `add_special`
false) and runs no chat-template expansion: only `content`, as literal text. A
literal special-token marker such as `<|im_start|>` counts as ordinary text,
where llama-server's default `parse_special` counts one token.

### Fill-in-the-middle

`POST /openai/v1/completions` is the legacy OpenAI completions shape mapped onto
llama-server's `/infill`: the model fills the gap between `prompt` and `suffix`.

```sh
curl -s localhost:29200/openai/v1/completions -H 'content-type: application/json' \
  -d '{"model":"@/llama/ornith","prompt":"def add(a, b):\n    ","suffix":"\n\nprint(add(1, 2))\n","max_tokens":16}'
```

Only a local llama route with `fim = true` ([configuration.md](configuration.md))
answers it, and its models row lists `/openai/v1/completions` in `serves`; every
other address is refused with the normal 4xx before dispatch. A chain cannot
serve it.

| Field                                         | Meaning                                                                                          |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `prompt`                                      | text before the gap; forwarded as `input_prefix`                                                 |
| `suffix`                                      | text after the gap; forwarded as `input_suffix`                                                  |
| `extra`                                       | `[{filename, text}]` neighbouring-file context, forwarded as `input_extra` (not an OpenAI field) |
| `max_tokens`, `temperature`, `stop`, `stream` | forwarded under llama-server's names (`max_tokens` as `n_predict`)                               |

The reply is the OpenAI `text_completion` envelope (`choices[0].text`,
`finish_reason`, `usage` once generation ends), buffered or streamed;
llama-server's own frames never reach the caller. The weekly `engined-probe`
sends one real fill to every route advertising `fim` and fails on a non-2xx.

## Translations

**Not production-safe.** `POST /openai/v1/audio/translations` is the
transcriptions verb with whisper asked to render the speech as English; same
multipart upload, `prompt` and `response_format`.

- A route serves it only with `translate = true`. An omitted key and
  `translate = false` refuse the path with a 400 naming the address, before any
  audio is decoded.
- Opting in does not mean the English is right. An English-only model handed the
  flag does not fail: it transcribes and returns something that reads like a
  translation. Check the verb against speech you understand before wiring a
  consumer to it.
- `GET /openai/v1/models` reports `translate: true` and a `serves` entry for
  this path on an opted-in route. Neither is a quality claim.
- Translation quality on large-v3-turbo-q8_0 is poor, so `translate = true`
  sits on the multilingual `medium` route instead. English can be confidently
  wrong ("gato" → "man", "mesa de madera" → "bed") while the same audio
  transcribes perfectly; the loss is in the model's translation head.
- `engined --probe`, which the weekly probe runs, checks that a route which did
  not opt in refuses the path. It also sends one synthesised Spanish clip to a
  `translate = true` route and grades the English by content-word recall
  (`src/probeTranslation.ts`); the gato/mesa substitutions fail it. It cannot
  catch a wrong translation of other speech.

```sh
curl -s localhost:29200/openai/v1/audio/translations \
  --form-string model=@/whisper/medium -F file=@clip.wav
```

Use `--form-string` for the model: an address begins `@/`, which `-F` reads as
"upload this file".

`@/whisper/medium.en` on that call is a 400 saying it does not serve the
endpoint (English-only). There is no `language` field: the target is English and
the source is whisper's to detect. `stream=true` is the same NDJSON as
transcriptions. A 200 is still not a claim the English is right.

## Rerank

`POST /openai/v1/rerank` scores a caller's documents against one query, the
second stage after `/openai/v1/embeddings`. It reaches a `role = "rerank"` route
by the body's `model` address.

```sh
curl -s localhost:29200/openai/v1/rerank -H 'content-type: application/json' \
  -d '{"model":"@/llama/rerank","query":"what is a broker",
       "documents":["a broker routes requests","bananas are yellow"]}'
```

```json
{
  "results": [{ "index": 0, "relevance_score": 2.5e-6 }, { "index": 1, "relevance_score": 1.3e-7 }]
}
```

Results are **ordered best-first** and `index` is into the array as sent. Scores
are the engine's own with no fixed scale: they order documents _within one
response_ and mean nothing across calls, models or engines.

On llama the model must be a **sequence-classification** conversion (`-seq-cls`):
the stock Qwen3-Reranker export lacks the rank head. The route's role needs
`rerank = true` in its `[route.args]`, or the child answers 501 naming the flag.
A rerank route is its own resident GGUF role, so a reranker, an embedder and a
chat model stay resident together.

The body is forwarded to the engine untouched past `model`. A chain name here is
a 400 naming the endpoint, as for embeddings.

## Images

`POST /openai/v1/images/generations` is the OpenAI-shaped verb a comfy engine
answers, so a caller needs no workflow format.

```sh
curl -s localhost:29200/openai/v1/images/generations \
  -H 'content-type: application/json' \
  -d '{"model":"@/comfy/local","prompt":"a red cube on a white table","size":"512x512"}' \
  | jq -r '.data[0].b64_json' | base64 -d > cube.png
```

| Field             | Meaning                                                                  |
| ----------------- | ------------------------------------------------------------------------ |
| `prompt`          | required, non-empty                                                      |
| `size`            | `<width>x<height>`, default `1024x1024`                                  |
| `n`               | 1 to 10, default 1; one render each with consecutive seeds, run serially |
| `negative_prompt` | not an OpenAI field; forwarded                                           |
| `seed`            | honoured when given; random otherwise                                    |
| `response_format` | `b64_json` (default) or `url`                                            |

Reply: `{created, data:[{b64_json}]}` or `{created, data:[{url}]}`.

`"url"` stores each render under the door's state directory and answers
`data[].url` built from this request's `Host` (so a TLS bridge's public name is
what the caller fetches). `GET /engined/v1/images/<id>` returns the bytes
(`Content-Type` from the suffix). The id is unguessable and any string the door
did not issue, a path included, is 404. The store keeps 64 renders, 256 MiB, for
seven days from write (not last GET), dropping oldest-first. There is no address
into the container's shared output directory.

A client sending `Accept: text/event-stream` gets SSE while the picture renders,
on this path and on `/images/edits`. A request refused before rendering (empty
prompt, bad size, missing checkpoint) is still a JSON error. Once the stream has
started, a failure is an `error` event and the status is already 200. Hanging up
cancels the wait.

| event      | data                                                                                                      |
| ---------- | --------------------------------------------------------------------------------------------------------- |
| `progress` | a sampler step: `value`, `max`, and when present `node` and `prompt_id`                                   |
| `preview`  | `bytes` and `format` (`jpeg` or `png`) when known; `image` (base64) only when the frame is at most 32 KiB |
| `image`    | the JSON body the endpoint returns without the stream                                                     |
| `error`    | the error object a JSON failure would return                                                              |

```sh
curl -N localhost:29200/openai/v1/images/generations \
  -H 'accept: text/event-stream' -H 'content-type: application/json' \
  -d '{"model":"@/comfy/local","prompt":"a red cube on a white table","size":"512x512"}'
```

This does not replace the [Comfy](#comfy) proxy: a node graph, custom sampler,
upscale chain or video job is not expressible as an OpenAI image request, and a
consumer needing them speaks comfy through `/engined/v1/comfy/...`.

The graph ships with the engine (`images_workflow` in `engines/comfy/spec.toml`).
The checkpoints it loads come from the comfy route's `[route.args]` (`unet`,
`clip`, `clip_type`, `vae`); a missing one is a 400 naming it.

**An image request cannot name a chain**: a second engine's render is a
different image, not a retry. This holds for both verbs.

### Editing an image

`POST /openai/v1/images/edits` is the same render started from the caller's own
image. It is multipart, since the image is the request.

```sh
curl -s localhost:29200/openai/v1/images/edits \
  --form-string model=@/comfy/local -F image=@cube.png \
  --form-string 'prompt=a deep blue cube on a white table' \
  | jq -r '.data[0].b64_json' | base64 -d > blue-cube.png
```

Use `--form-string` for every field but the image: `-F model=@/comfy/local`
makes curl look for a file `/comfy/local` and exit 26. The same applies to
translations.

`prompt`, `n`, `negative_prompt`, `seed` and `response_format` mean what they do
above. There is no `size`: the input's dimensions are the output's.

| Field     | Meaning                                                                        |
| --------- | ------------------------------------------------------------------------------ |
| `image`   | required, at most 32 MiB (413 past that)                                       |
| `denoise` | how much of the input the sampler discards, above 0 and at most 1; default 0.9 |

At 1.0 nothing of the input survives, which is `/images/generations`. The 0.9
default comes from Chroma1-HD, where a red cube asked to become blue stayed red
at 0.6 and 0.75; re-check against your own checkpoint. The door uploads the
image into the container's input directory before submitting. The graph is
`images_edit_workflow` in the same spec.

## Comfy

Comfy is a **modelless** engine, addressed only as `@/comfy/local`. It is
reached through a mediated proxy under `/engined/v1/comfy/:engine/:upstream/...`,
never at a raw container address: `object_info`, `prompt`, `upload/image`,
`view`, `ws`, `history/:promptId`, `POST /history` and `queue` forward through
the door by address. This keeps call recording and egress ceilings in one place,
so no raw container address is handed out.

`GET /view` and `POST /queue` are mediated against what the door has seen: the
`prompt_id`s `POST /prompt` returned and the output filenames a completed
`/history` read surfaced for them. A caller-supplied filename never becomes a
URL on its own say-so.

`POST /upload/image` stores the image under a namespaced filename in the
container's input directory. Form `type=temp` sends it to the temp directory
instead (a tmpfs, emptied on every Comfy start) for a caller that must leave
nothing behind. Any other `type`, and every `subfolder` and `overwrite`, is
pinned.

`POST /history` is the erase verb. The body is
`{"delete": [promptId, ...], "uploads": [name, ...]}`, both optional; any other
shape is 400.

- `delete`: only prompt ids this door bound for this caller are forwarded to
  ComfyUI as `POST /history {"delete": [...]}`; the rest are dropped. For each
  kept id the door deletes every bound `type=temp` output, then drops the
  binding, so a later `GET /view` for those files is refused.
- `uploads`: a name is deleted from the temp directory only when this origin
  uploaded it with `type=temp`; others are dropped.
- The 200 is `{"deleted": [promptIds], "uploads": [names]}`, naming only what
  was erased.

`POST /cancel` is the door's own verb; comfy's unscoped `/interrupt` is never
forwarded. The caller sends `{"prompt_id": "<id>"}`, an id this door bound
through `POST /prompt`, or the call is a 404. A success is `{prompt_id, cancelled}`
reporting what the container did; anything it refused is a 502 carrying
comfy's own status.

| Reply                                                             | Meaning                                        |
| ----------------------------------------------------------------- | ---------------------------------------------- |
| 200 `{"cancelled": "running"}`                                    | the prompt was executing and was interrupted   |
| 200 `{"cancelled": "pending"}`                                    | it was queued and dropped without an interrupt |
| 200 `{"cancelled": "finished"}`                                   | nothing left to stop; nothing sent             |
| 502 `comfy queue could not be read`                               | nothing was proven and nothing sent            |
| 502 `comfy refused to interrupt "<id>" (http <status>)`           | the prompt was running and still is            |
| 502 `comfy refused to drop "<id>" from its queue (http <status>)` | the prompt was pending and is still queued     |

Only a `running` cancel truncates work already done.

- A `pending` cancel is confirmed by a second queue read, because comfy answers
  200 to a delete that removed nothing. A prompt that started rendering in that
  window is interrupted and reported `running`.
- A `running` cancel sends `/interrupt`, safe because **this door keeps one
  prompt in a comfy container at a time**: nothing is queued behind the running
  job to inherit the GPU. An interrupt after the prompt finished stops nothing.
- A caller aborting `POST /prompt` after the door forwarded it fires the same
  gated cancel.

That gate is the one behaviour change a comfy consumer sees:

| Container state  | What `POST /prompt` does                                                 |
| ---------------- | ------------------------------------------------------------------------ |
| free             | forwards at once and answers with comfy's own `prompt_id`                |
| render in flight | holds until it ends, so the wait moves from comfy's queue to the request |

A container not drained within the engine's `drain_timeout_seconds` (default 15
minutes) answers 503 naming the engine and that key.

The binding table those verbs read is bounded by age and count. A binding
lasts **seven days** from submission (polling does not extend it), and the door
keeps at most the 1000 most recent across every comfy engine and caller,
evicting oldest-first, in memory and on disk, surviving restart. Plan to fetch
an output within a week; on a busy box the count can drop something younger.
Past either bound, `GET /view` refuses an output this door produced and
`/cancel` and `POST /queue` 404 an id they once knew.

## Provenance

Every call writes one structured JSON line to journald:

```json
{
  "chain": "chain-private",
  "requested": "chain-private",
  "attempts": [
    {
      "engine": "llama",
      "model": "ornith",
      "ok": true,
      "duration_ms": 9203,
      "model_reported": "ornith",
      "model_resident": "ornith"
    }
  ],
  "engine_used": "llama"
}
```

`model_reported` is the id the engine echoed in its body, proving the request
reached it; `model_resident` is read from that engine's own
`GET /openai/v1/models` and names the GGUF that served it. A streamed call's
line is written when the stream ends, so a mid-body disconnect lands as that
attempt's failure. `journalctl --user -u engined` is the query; engined enforces
no spend ceiling.

### What a call cost

`usage` on an attempt is what the engine reported, copied not derived:
`prompt_tokens`, `completion_tokens`, `total_tokens` and `cost_usd`, each present
only if sent, and a non-number is dropped rather than coerced. `cost_usd`
appears where the thing that ran priced the call itself, in practice the agentic
CLIs; engined never multiplies tokens by a rate card. So an agentic attempt can
carry a cost and no `prompt_tokens`: claude splits input across three cache tiers
billed at different rates, so their sum is not a prompt size worth charging.
Summing these lines gives what a paid upstream cost and which consumer spent it.

Read the absences; a sum treating them as zero is wrong:

- **`"streamed": true` and no `usage`**: the upstream stated no cost in its
  frames. For an OpenAI-shaped one, the caller did not send
  `stream_options: {"include_usage": true}`, the only thing that puts a usage
  frame in a stream. Cost unknown, not zero. The door forwards a chat body
  untouched, so the fix is the consumer's.
- **no `usage` and a `version`**: an agentic hop whose CLI stated nothing. The
  shipped CLIs state their accounting, each read in its own spelling: claude's
  `usage.output_tokens` plus `total_cost_usd`, cursor's camelCase
  `usage.outputTokens`.
- **no `usage`, no `version`, not streamed**: the engine reported nothing.
  Every whisper transcription is this.

A streamed reply's `usage` is read from the frames at the end; the last usage
frame wins, and a stream that dies after stating its cost still records it. A
local llama stream can show no `usage` while having done work: it reports
counts in a `timings` object instead, and `timings.prompt_n` is only the
uncached remainder under a prefix-cache hit. Deriving from it would be engined's
arithmetic, so it is not done.

## Usage

`GET /engined/v1/usage?days=N` (default 7, max 90; a non-positive or non-integer
`days` is a 400) returns per-day, per-route totals folded from the provenance
records, with no request content or id. Day files older than 90 days are
deleted on the periodic flush.

```json
{
  "object": "list",
  "data": [
    {
      "date": "2026-09-26",
      "route": "llama/ornith",
      "requests": 42,
      "ok": 40,
      "failed": 2,
      "prompt_tokens": 8123,
      "completion_tokens": 2044,
      "duration_ms": 915300,
      "egress": "none"
    },
    {
      "date": "2026-09-26",
      "route": "claude",
      "requests": 3,
      "ok": 3,
      "failed": 0,
      "cost_usd": 0.41,
      "duration_ms": 61200,
      "egress": "remote"
    }
  ]
}
```

- `date` is a UTC calendar date; a day rolls over at 00:00 UTC.
- `route` is `engine` for a modelless or agentic route, `engine/model`
  otherwise (not the `@/...` address): routes sharing one `(engine, model)` pair
  across upstreams fold into one total.
- `prompt_tokens`, `completion_tokens` and `cost_usd` sum only attempts that
  reported them and are absent, never zero, when none did.
- `duration_ms_max` is the slowest single attempt. `queue_ms` sums
  `x-engined-queue-ms` over attempts that reported one, absent when none did.
  Provenance attempts carry `queue_ms` and, for the call that launched a downed
  container, `start_ms`.
- `egress` is the most recently observed category, not a sum.

Totals are one JSON file per day under the state directory, held in memory,
flushed at most every 10 s and on shutdown; reads answer from memory. A day's
file that is missing or unparseable starts that day fresh.
