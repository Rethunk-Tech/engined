# HTTP API

TCP on **`29200`** on every interface, both families. No authentication, no
tenancy, no TLS: put a proxy with its own auth in front of it to restrict who
reaches it. `listen_port` overrides the port.

Every request is origin-checked first, on every endpoint including reads: any
`Origin` (including `"null"`) or a `Sec-Fetch-Site` other than `none` is
refused. A request carrying no `Origin` and no
`Sec-Fetch-Site` is served normally, which covers every CLI and server
consumer. See [security-model.md](security-model.md) for why a browser is
treated as a caller.

## Routes

| Route                                     | Method    | Answered by                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ----------------------------------------- | --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `/openai/v1/chat/completions`             | POST      | `openai-http`, `agentic-cli`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `/openai/v1/completions`                  | POST      | `llama`, only a route declaring `fim` — legacy OpenAI completions shape over llama's own fill-in-the-middle. See [Fill-in-the-middle](#fill-in-the-middle)                                                                                                                                                                                                                                                                                                                                                   |
| `/openai/v1/embeddings`                   | POST      | `openai-http`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `/openai/v1/rerank`                       | POST      | `openai-http`: `{model, query, documents}` in, `{results:[{index, relevance_score}]}` out — see [Rerank](#rerank)                                                                                                                                                                                                                                                                                                                                                                                            |
| `/openai/v1/audio/speech`                 | POST      | `tts`; `"stream": true` returns PCM as it is synthesized, `"stream": "ndjson"` the engine's own frames with synthesis progress, and on each `chunk` frame the `words` it carries (`{text, start, end}` in seconds from the start of the utterance; every shipped engine reports them: kokoro and piper from their own phoneme timings, chatterbox by forced alignment of what it produced). `voice`, `speed` and `instructions` reach the engine under its own names; any other field is forwarded untouched |
| `/openai/v1/audio/transcriptions`         | POST      | `stt`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `/openai/v1/audio/translations`           | POST      | `stt`, only a route that opts in with `translate = true`. The default (key absent) refuses the path. Not production-safe: the English can be confidently wrong while transcription of the same audio is fine. See [Translations](#translations)                                                                                                                                                                                                                                                              |
| `/openai/v1/images/generations`           | POST      | `comfy`: `{prompt, size, n, negative_prompt, seed, response_format}` in, `{created, data:[{b64_json}]}` or `{created, data:[{url}]}` out — see [Images](#images)                                                                                                                                                                                                                                                                                                                                             |
| `/openai/v1/images/edits`                 | POST      | `comfy`: multipart `image` + `prompt`, the same render started from the caller's own image — see [Editing an image](#editing-an-image)                                                                                                                                                                                                                                                                                                                                                                       |
| `/openai/v1/models`                       | GET       | every dispatchable address, as a row — see [Choosing a model](#choosing-a-model)                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `/openai/v1/models/{id}`                  | GET       | the same row the list would have carried for that address, or 404. The `{id}` is URL-encoded (`@%2Fllama%2Fornith`)                                                                                                                                                                                                                                                                                                                                                                                          |
| `/engined/v1/audio/voices`                | POST      | multipart `file`: stores one voice-clone reference and answers `{voice, bytes}`, the handle a later `/audio/speech` names — see [Cloning a voice](#cloning-a-voice)                                                                                                                                                                                                                                                                                                                                          |
| `/engined/v1/images/:id`                  | GET       | a render stored for `response_format: "url"` — see [Images](#images)                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `/engined/v1/engines`                     | GET       | engine list, state, and the fix for anything unavailable                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `/engined/v1/start`                       | POST      | warms the route(s) an address or chain name resolves to; each row's `started` says whether this call launched it                                                                                                                                                                                                                                                                                                                                                                                             |
| `/engined/v1/probes`                      | POST      | `engined --probe` reports its translation and rerank verdicts here: `{results: [{address, kind, quality, detail}]}`; an address no route answers for is a 400 and records nothing                                                                                                                                                                                                                                                                                                                            |
| `/engined/v1/tokenize`                    | POST      | `{model: "@/engine/model", content}` in, `{tokens: <count>}` out — a vocab-only token count for a local GGUF route, no engine started and no weights loaded. See [Vocab-only tokenize](#vocab-only-tokenize)                                                                                                                                                                                                                                                                                                 |
| `/engined/v1/detokenize`                  | POST      | `{model: "@/engine/model", tokens}` in, `{content}` out — the inverse join of those ids against the same CPU vocab. See [Vocab-only tokenize](#vocab-only-tokenize)                                                                                                                                                                                                                                                                                                                                          |
| `/engined/v1/engines/:id/stop`            | POST      | stops one engine now, rather than waiting out idle-stop                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `/engined/v1/engines/:id/release`         | POST      | drops the weights but leaves the container up. Comfy frees its memory; a llama engine unloads the resident model of every role no lease holds through the router (`?model=` narrows it), `409` while a lease holds one. Any other kind has no release                                                                                                                                                                                                                                                        |
| `/engined/v1/engines/:id/hold`            | POST      | stops the engine and keeps it stopped, so another process can load the same weights without racing this door for the pool. `?seconds=` (default 1800, max 3600) is a TTL, not a lock: a holder that dies releases it by lapsing. Re-holding extends. A start refuses while it stands                                                                                                                                                                                                                         |
| `/engined/v1/engines/:id/unhold`          | POST      | ends a hold early rather than waiting out its TTL                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `/engined/v1/engines/:id/obtain`          | POST      | fetches missing spec `[[artifact]]` files for that engine; SSE `step` / `line` / `exit`. 404 when the spec declares no artifacts, 409 while one is already running                                                                                                                                                                                                                                                                                                                                           |
| `/engined/v1/engines/:id/logs`            | GET       | `docker logs --tail` for a container-backed engine. `?follow=true` answers SSE from `docker logs -f --tail N` instead: `line` events (`{stream, line}`), then `exit`; the child is killed when the caller hangs up                                                                                                                                                                                                                                                                                           |
| `/engined/v1/engines/:id/resources`       | GET       | what a running container holds, read from inside it                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `/engined/v1/engines/events`              | GET       | SSE: a snapshot, then every engine state change as it happens — snapshot and live frames carry the same `roles[]` as `GET /engined/v1/engines`                                                                                                                                                                                                                                                                                                                                                               |
| `/engined/v1/upstreams/:id/refresh`       | POST      | fetches that upstream's provider `/models` list now and caches it                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `/engined/v1/comfy/:engine/:upstream/...` | GET, POST | mediated Comfy proxy — see [Comfy](#comfy)                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `/engined/v1/usage?days=N`                | GET       | per-day, per-route call totals for the last `N` days (default 7, max 90) — see [Usage](#usage)                                                                                                                                                                                                                                                                                                                                                                                                               |

`/engined/v1/engines/:id/tokenize` and `/engined/v1/engines/:id/apply-template`
proxy through to the named llama engine. If no chat model is resident, the
door warms the engine's local chat route (`keep_resident` when one is pinned)
before injecting that model where the body omits one. Any other engine id is refused with a 400 naming it
unknown — they are llama.cpp routes, not a general engine surface, and that is
true of every kind that is not llama, not only ids that never existed.

`/openai/v1/audio/transcriptions` forwards `language`, `response_format` and
`prompt` to the engine. A request naming no `language` is sent `language=auto`
to a local whisper route (as OpenAI's verb auto-detects), because whisper-server's
own default is English, which would translate speech in another language. `prompt` is whisper's initial prompt: a short list of
vocabulary the caller expects to hear, which is the only lever that moves a
proper noun the model has never seen. The remote STT dialect has no equivalent,
so it is dropped there rather than translated.

A `stream=true` form field on that verb answers in NDJSON instead: one
`{"phase":"segment", "text", "start", "end"}` frame per segment as the model
decodes it, then a terminal `{"phase":"done", "text"}` carrying the whole
transcript, or `{"phase":"error", "detail"}`. The frames are the engine's own
intermediate output, and hanging up mid-body stops the decode rather than
leaving it running. `response_format` names a whole-transcript format, so
asking for `srt`/`vtt`/`text` alongside `stream` is a 400 rather than a
silently ignored field, and the remote STT dialect refuses to stream for the
same reason it drops `prompt`: it has no equivalent.

A form cannot carry a recording that is still being made -- a multipart part is
only readable once the boundary after it has arrived, so the door holds the
whole upload before the engine sees a byte of it. The live shape is the same
verb with `?stream=true` and the audio as the request body:

```sh
record | curl -sN --no-buffer -X POST -T - -H 'Content-Type: audio/wav' \
  'http://127.0.0.1:29200/openai/v1/audio/transcriptions?stream=true&model=@/whisper/medium.en'
```

`-T -` rather than `--data-binary @-`, which reads all of stdin before it sends
anything and so streams nothing.

`model`, `language`, `prompt` and `response_format` ride in the query string,
and the reply is the same NDJSON. The engine decodes what has arrived rather
than waiting for the end of it: fed at 1x realtime, a 20.09s recording's first
frame lands 4.59s in, against 0.95s _after_ the upload finishes for the same
audio sent as a form. Sub-second uploads gain nothing from it -- there is
nothing to decode ahead of -- and a body that is not a WAV has no sample
boundaries to cut windows on, so it streams no intermediate frames either way.

The `segment` frames on a live body are provisional: a decode of the first four
seconds of a sentence is not a decode of the sentence, and each pass holds back
the phrase its window cut in half rather than emitting a fragment nothing
completes. The `done` frame is not provisional. It is the buffered verb's own
answer to the completed upload, produced by the handler that answers it, so a
streamed transcript and a buffered one are the same string -- identical byte
for byte over 15 clips from 2.4s to 41.6s, where matching the two decodes by
flags alone left 6 of them disagreeing.

### Cloning a voice

A `tts` engine that clones (both chatterbox images) conditions on a reference
recording, and a container reads only what the door mounted into it — so the
reference is uploaded, never named:

```sh
curl -F file=@reference.wav http://127.0.0.1:29200/engined/v1/audio/voices
{"voice":"vc_cef8305b2eb7c0bf8766de6b1f5d0fab.wav","bytes":176684}
```

Send that `voice` back on `POST /openai/v1/audio/speech` and the door turns it
into the path it chose, under the read-only mount the engine's spec declares.
The handle is the only thing a caller ever holds: a `vc_` string the door did
not issue is refused with a 400 rather than reaching an engine, and a `voice`
that is not a handle — a voice name, or a path baked into an engine image —
is forwarded untouched, so an engine that cannot resolve it still answers 502
naming the path rather than quietly speaking in the wrong voice.

The store keeps the 64 least-recently-spoken-with references, 16 MB each at
most; a handle that has fallen off the end is refused, and re-uploading the
file issues a new one.

| Status | When                                                                                                                                                                                                                                                                                                                                            |
| ------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 413    | any upload past that verb's ceiling: a voice reference, a transcription or translation recording, an image-edit `image`, or a comfy `POST /upload/image`. Refused on `Content-Length` when declared; otherwise the cap is counted in bytes as the body arrives, and a chunked upload that reaches it is refused without the rest being buffered |
| 400    | a body that is not the multipart form that verb reads                                                                                                                                                                                                                                                                                           |

`/openai/v1/` carries the OpenAI-compatible endpoints and `/engined/v1/` this
door's own. `/anthropic/v1/` carries the Anthropic Messages verb
(`messages`, `messages/count_tokens`), and `/openai/v1/responses` the OpenAI
Responses verb: both are chat-role verbs, proxied like chat through the llama
role lease to llama-server's own `/v1/messages` and `/v1/responses`, or
forwarded to a remote upstream (its `base_url` joined to `/v1/messages` for an
`anthropic` wire, which also gets `anthropic-version`). Chains, provenance and
streamed usage behave as chat; `count_tokens` is not chainable and records no
usage. An unclaimed prefix 404s like any other unmatched path.

## Cursor door

`cursor_port` (default 29201) is a second cleartext listener for the Cursor
protocol. `/aiserver.*` rides with the rest of the door on `listen_port`.
`/agent.v1.*` — in particular `/agent.v1.AgentService/Run` — is the HTTP/2
turn stream and is served on `cursor_port`. cursor-agent picks those with
ALPN, so a TLS terminator has to sit in front: the shipped
`engined-tls` container runs `Caddyfile.cursor` at `engined.localhost:29443`
and splits the two backends. Caddy mints an internal CA; point
`NODE_EXTRA_CA_CERTS` at the root the container writes under the state
directory (`…/caddy/caddy/pki/authorities/local/root.crt`). The Caddyfile
backend ports must match `listen_port` and `cursor_port`. See
[security-model.md § Anyone who reaches the door](security-model.md#anyone-who-reaches-the-door-has-all-of-it).

## Error bodies

Every JSON error on `/openai/v1/*` and `/engined/v1/*` uses OpenAI's object,
not a bare string:

```json
{ "error": { "message": "...", "type": "invalid_request_error", "param": null, "code": null } }
```

`type` follows the status: `invalid_request_error` for other 4xx,
`authentication_error` for 401, `insufficient_quota` for 402,
`permission_error` for 403, `not_found_error` for 404, `rate_limit_error`
for 429, `server_error` for 5xx. `param` and `code` are always null. A chain
that stops without an answer keeps `attempts` beside `error`.

A JSON request body, a comfy `POST /prompt` included, is capped at 32 MiB,
counted in bytes as they arrive: a declared `Content-Length` over that, or a
chunked body that reaches it, is 413 `JSON body too large` without the rest
being buffered. A body that is not a JSON object is 400 `invalid JSON body`,
and an upload the caller abandons partway is 400 `request body could not be
read`. Multipart uploads carry their own per-verb caps, enforced the same way:
see the upload status table under [Cloning a voice](#cloning-a-voice).

## Choosing a model

An engine has no address of its own — `[[upstream]]` carries `base_url`,
`secret` and `egress`, and an address always names a route, never a bare
engine or a bare model id. A caller absent or empty on `model` is a 400 rather
than defaulted, because a request that has not said where a prompt should run
has not said whether it may leave the machine. The OpenAI `model` field takes
one of four spellings:

| Form                      | Example                            | Meaning                                                                                                                                                                                        |
| ------------------------- | ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@/model`                 | `@/ornith`                         | the highest-preference route offering that model, ordered local → `lan` → `remote` → declaration. Does not walk on failure — a caller wanting fallback writes a chain                          |
| `@/engine/model`          | `@/llama/ornith`                   | upstream defaults by the engine's trait: ambient for an `optional`-upstream engine, `local` for `self`, its single upstream for `required` (an error if it has more than one)                  |
| `@/engine/upstream/model` | `@/llama/local/ornith`             | fully explicit                                                                                                                                                                                 |
| `@/engine/upstream`       | `@/comfy/local`                    | a **modelless** engine, whose routes declare no `model`. This is its only form: there is no one-segment address for it, and a third segment is a parse error because there is no model to name |
| chain name                | `chain-private`, `@/chain-private` | an ordered fallback list — chat, speech and transcription. `@/<chain-id>` is the same chain as the bare id                                                                                     |

A bare model id or a bare engine id (no `@/`) is not a valid `model` value —
an unqualified string resolves only as a chain name, and anything else is a
400 naming it unknown.

A chain hop is `@/engine/model`, `@/engine/upstream/model`, `@/engine/upstream`
for a modelless engine, or `@/<chain-id>`. The last inserts that chain's hops
in order; a cycle is a parse error, and a disabled chain contributes nothing.
A request names that chain by its bare id (`chain-private`) or `@/<chain-id>`
(`@/chain-private`); both are the same chain. When that one segment is both a
served chain id and a route model id, the chain wins.

### What a claude agentic route honours beyond prose

Only a claude agentic route (never opencode or cursor) takes these, and a
request carrying one of them elsewhere is a `400` (a `502` inside a chain, so a
later hop can answer):

- `reasoning_effort` becomes claude's `--effort`; a level the route's
  `capabilities.reasoning` does not list is a `400`.
- `response_format: {"type":"json_schema","json_schema":{"schema":{...}}}`
  becomes `--json-schema`, and the validated object is returned as
  `message.content` (JSON text). The row says so with
  `capabilities.json_schema: true`. `json_object` stays refused.
- `image_url` parts that are `data:image/(png|jpeg|gif|webp);base64,` URLs reach
  claude as base64 image blocks in one stream-json user message on stdin
  (`--input-format stream-json`); nothing is written to the workdir. A remote
  image URL, or any image on a research call, is refused. An opencode or cursor
  row does not list `image` in `capabilities.input`.

### Cursor's reasoning ladder

`@/cursor/<base>` collapses Cursor's own flat catalog (one id per reasoning
depth and priority tier, e.g. `claude-sonnet-5-thinking-high`) onto one
address per base, one row per base rather than one per collided id.
`capabilities.reasoning` on that row lists the effort words the base actually
offers (e.g. `["low","medium","high"]`); `reasoning_effort` and
`service_tier` in the request body pick which of the base's real ids
actually answers, walking to the nearest offered depth when the exact one is
absent; `service_tier: "priority"` selects the `-fast` sibling at that depth.

A base where a plain and a `-thinking` sibling carry the same effort word
(`claude-sonnet-5-high` next to `claude-sonnet-5-thinking-high`) cannot be
told apart by `reasoning_effort` alone: `GET /openai/v1/models` marks such a
base with `capabilities.thinking: true`, and a caller on one sends `thinking:
true`/`false` in the body to pick the `-thinking` sibling or the plain one.
This is engined's own request extension — Cursor's real API has no such
field. Absent, behaviour is unchanged from before this field existed: the
plain sibling collapses onto reasoning level `none`, reachable only when
nothing at a lower effort is asked for, and only its lowest-effort variant
stays addressable there.

The `@/` prefix exists because the obvious spelling collides with reality: a
Hugging Face id is already `org/model`, and a GGUF filename is the same
shape, so a bare `engine/model` cannot be told apart from a repo name — and a
route's `wire_model` (the id its upstream actually knows, sent on the wire in
`model`'s place, for exactly the case where that id itself contains a slash)
makes this doubly true today: the address grammar and the wire id are
deliberately different strings so one plain segment separator can serve both.
`@/` is what makes the namespace unambiguous without banning slashes from
either side.

A remote `openai-http` route with `model = "*"` expands from that provider's
`/models` list, minus any id the upstream's `exclude_models` matches (those 404 like unknown models). Each provider id becomes an address segment by replacing
`/` with `%2F` and nothing else; the reverse is what the hop sends as
`wire_model`. `@/engine/*` is a 400 — the sentinel is not a served id. A
declared alias that already claims the same `wire_model` is listed once, as
the alias. Empty or expired inventory adds no discovered rows.
`GET /engined/v1/engines` `capabilities[]` stays the declared routes; expansion
lives only on this menu.

`GET /engined/v1/engines` also carries `discovery`, keyed by `claude` and `cursor` when enabled: `{fetched_at, models, last_error?, findings}`.

|              |                                                                                                                                                                                                                        |
| ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `fetched_at` | ISO time the list in use was last fetched, so its age is how stale the menu is                                                                                                                                         |
| `last_error` | present while the latest refresh failed (the previous list keeps serving) and clears on the next success                                                                                                               |
| `findings`   | declared routes discovery makes redundant (`duplicate`: the route states nothing discovery does not already serve) or stale (`retired`: the provider no longer lists the model), each with `route` and a literal `fix` |
| Probe        | `engined --probe` prints findings as passing lines and never fails on them                                                                                                                                             |
| `--json`     | `engined --probe --json` includes that same `discovery` object, so `last_error` and `fetched_at` are visible without parsing the engines list a second time                                                            |
| Timeout      | a provider that does not answer within 30 s counts as a failed refresh                                                                                                                                                 |

### Probe verdicts

`engined --probe` hands its translation and rerank verdicts to the door (`POST /engined/v1/probes`), which keeps the latest per address in memory until it restarts. Both listings then carry them; an address nothing has probed carries no field, and absent is never a pass.

- `GET /engined/v1/engines`: each engine has `probes?: [{address, kind, quality, detail, at}]`. `kind` is `"translation"` or `"rerank"`, `quality` is the verdict, `detail` the probe's line, `at` an ISO-8601 instant. A running engine can fail a probe with `last_error` unset, so a client shows a `quality: false` entry beside `last_error`.
- `GET /openai/v1/models`: a row has `probe?: {kind, quality, detail, at}`, shaped so `row.probe` passes straight into `refuseTranslate(translate, probe)`. The translation probe has two halves. An English-only transcription route must refuse `/translations`. A `translate = true` route is sent a 2.5-second synthesised Spanish clip ("El gato negro duerme en la mesa de madera") and its English is graded against "the black cat sleeps on the wooden table" by content-word recall (reference words minus a short stopword list, multiset match, no stemming); `quality` is true at recall 0.6 or above, and `detail` carries the score and the reply. That is one clip, so it catches the recorded "gato" to "man" failure and says nothing about other speech. A route no probe has reached has no `probe`, and a translate request against it stays refused.

`GET /openai/v1/models` reports one row per address inside the surviving
OpenAI `{"object":"list","data":[...]}` envelope — never a bare id. Each row
is `{id, engine, upstream, model, display_name, egress, streaming, tools, serves, role, vision, state,
capabilities}`, plus `hops` and `declared_hops` on every chain and `unavailable_hops` on a chain
that has any. `display_name` is present only when the route declared one; a
row without it omits the field, and a chain never carries it.
`default: true` marks the one route per `claude` or `cursor` engine a client should preselect (the engine's `default_model`, else the newest Sonnet or Cursor's own default); every other row omits it. Those engines' routes come from the provider's own model list as well as from config.

`capabilities.context_in` is the route's own declared value when it has one;
for an undeclared local llama route it is derived instead, from the same
`ctx-size`/`parallel`/`kv-unified` merge the launcher renders into the preset
INI — `ctx-size` divided across `parallel`'s slots unless `kv-unified` (or a
non-splitting `parallel`) gives every slot the whole, undivided pool. A
wildcard catalog route takes the window its provider's `/models` row states
(`context_length`, `context_window`, `max_context_length`, `max_model_len` or
`max_input_tokens`). A remote route on OpenAI, DeepSeek or the Gemini API,
whose rows state none, takes that provider's published window for the model
families engined knows (`src/knownContext.ts`). Absent for any other
undeclared route.

`hops` is where a chain says what it resolves to, and the only place it can:
a chain is not any one engine's route, so `engine`, `upstream`, `model` and
`egress` are all absent from its row. It carries the hop addresses in order,
and it is present on exactly the chain rows -- a route row never has it, so
its presence is also what tells the two kinds of address apart. Without it a
healthy chain is the least informative row in the menu, since
`unavailable_hops` is absent precisely when nothing is broken; with it, a
caller can see that `chain-private` and `@/llama/ornith` are one destination
listed twice rather than two models.

`declared_hops` is the hop list as the operator wrote it: the hop strings
in order, including a nested `@/<chain-id>`. `hops` stays the expanded leaf
addresses. The field is present on every served chain, and equals `hops`
when every hop was already a route. A non-chain row omits it.

`capabilities.context_in`/`context_out` on a chain row are the **minimum**
across its hops, never the first hop's own: a caller planning a prompt size
against a chain needs the window every hop can actually honour, not the one
the fallback order happens to try first.

`serves` is the route's own, not its engine's: a role that claims a path
answers only that path (`embedding` answers `/openai/v1/embeddings`, `rerank`
answers `/openai/v1/rerank`), a role that claims none answers everything no
other role claims, and a route with no role whatever its engine serves -- so
`@/llama/embed` is never offered as a chat model, and a chat request to it is
a 400. The same
per-route `serves` rides on each entry of an engine's `capabilities[]` in
`GET /engined/v1/engines`.

`role` is the route's inference role, and the only field that tells a vision
address from a chat one: both serve `/openai/v1/chat/completions`, so `serves`
separates the roles that claim a path of their own from everything else and
nothing more. It is
absent on a route that declares none, and on a chain row for the same reason
`engine` is. It rides on each `capabilities[]` entry in
`GET /engined/v1/engines` too.

`vision` splits the vision role in two, and is present on every vision row and
no other:
`"describe"` names a model that reads a scene back in prose, `"read"` one that
recognises the characters printed in an image. They serve the same path and
declare the same capabilities, so this is the only thing a consumer can pick
on — see [configuration.md](configuration.md).

### Vision bridge

A `role = "chat"` route may declare `vision_bridge`, the address of a
`role = "vision"` route on the same box. When a chat request to it carries an
OpenAI image content part (`image_url` with a `data:` URI or an `http(s)://`
one), engined bridges it before dispatching the rewritten request to the
route the caller actually addressed:

| Step | What happens                                                                                                                                                                    |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1    | each image goes to the bridge address first, one image per request                                                                                                              |
| 2    | the bridge call runs at low temperature, `max_tokens` around 512, with a fixed system instruction to transcribe any visible text verbatim and then describe the image concisely |
| 3    | the image part is replaced with a text part `[Image N: <caption>]`, in order                                                                                                    |

A caller can now attach an image to a model that has no image input of its
own.

`GET /openai/v1/models` reports `capabilities.input` including `"image"` and a
`vision_bridge` field naming the bridge address on such a route, so a
consumer can show an image-attach affordance for it exactly as it would for a
real vision route.

A bridge call that fails, or a bridge route that is unavailable, refuses the
whole request with the door's normal 4xx/5xx shape naming the bridge and the
image index — the image is never silently dropped. The bridge attempts (route,
ok, duration, token usage) ride alongside the call's own attempts on the
provenance line as `vision_bridge`; the caption text itself is never logged.

A chain row omits `engine`/`upstream`/`model`/`egress` because
no single one answers for every hop, and reports `streaming` and
`capabilities` off its first hop instead -- the hop a request starts on.
`streaming` is the engine spec's answer unless the route itself declares one.

`state` on a chain answers "can I send this a request", not "is every hop
healthy":

- A chain advances past a hop it cannot reach, so it is usable as long as one
  hop is: `state` is the first hop that can answer, and `state: "installed"`
  therefore means _some_ hop can answer -- possibly not the first.
- `unavailable_hops` is the other half of that answer: the hop addresses that
  cannot, each for the reason a direct row to it would give -- an engine that
  is not installed, or an upstream whose address or secret does not resolve.
- It is absent when every hop can answer, and absent on every non-chain row.
- When it lists every hop of the chain, nothing can answer and `state` reads
  `unavailable`.

## Chains

A chain is an ordered list a consumer names instead of one model. It advances
on a 5xx, an empty body, or a 401/402/403/429 — those four are credential- and
rate-shaped, not the caller's fault, so a sibling engine gets a turn. Every
other 4xx still stops the chain: a caller's own bad request is not something a
second engine can fix.

### Which endpoints take one

`/chat/completions`, `/audio/speech` and `/audio/transcriptions`. Embeddings do
not: a vector from a second engine is not comparable with the first's, so
falling back would answer with something the caller cannot use against what it
already stored.

Hops are not pre-checked against the endpoint. A hop that does not serve it
fails as itself and the next one is tried, so a chain of chat engines posted to
`/audio/speech` comes back with each hop's own reason rather than one sentence
about the chain.

**A recording streamed as the request body cannot use a chain.** The upload _is_
the request, and the first hop consumes it; a second hop would be handed a
drained body and would transcribe silence while reporting success. That is
refused with a 400 naming the fix — send the recording as a multipart upload,
whose bytes can be replayed. A buffered transcription and every speech request
chain normally.

A chain across audio engines records one provenance line carrying every hop,
the same as a chat chain.

`chain-private` is one hop on purpose: it is the name a consumer points at to
say _this prompt does not leave the box_, and keeping it a chain means adding
a second local engine later is a config edit rather than a consumer change.

`GET /openai/v1/models` reports both hop lists on a chain row. `hops` is the
expanded leaf addresses, in order. `declared_hops` is the hop strings as
written, in that same order, including `@/<chain-id>`. It is present on every
served chain, including one whose hops were already routes, where the two
lists match. A disabled chain is omitted entirely, and a non-chain row omits
`declared_hops`.

A chain hop may leave the machine, and provenance is why that is allowed at
all. A hop that cannot say which engine answered is not auditable, and an
unauditable egress is not one this design accepts.

## Answering-route headers

Every content verb — chat completions, completions, embeddings, rerank,
speech, transcriptions, translations, image generations and edits — answers
with the same facts provenance already writes to journald, as headers a
caller can read without tailing a log:

| Header               | Carries                                                                                                                                                                                                                                                                                                                                                                                     |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `x-engined-route`    | the answering address, `@/<engine>/<model>` or the three-segment form when a route carries its own upstream                                                                                                                                                                                                                                                                                 |
| `x-engined-upstream` | that route's resolved `[[upstream]]` id, or `local`; absent for an ambient route                                                                                                                                                                                                                                                                                                            |
| `x-engined-egress`   | that route's `egress`                                                                                                                                                                                                                                                                                                                                                                       |
| `x-engined-chain`    | the chain name the caller addressed; absent when the caller named a route directly                                                                                                                                                                                                                                                                                                          |
| `x-engined-cost-usd` | what the answering hop itself reported the call cost, in dollars; only an agentic CLI reports one, so absent for every other engine                                                                                                                                                                                                                                                         |
| `x-engined-queue-ms` | how long the call waited for a local llama role lease once its container was already up, in milliseconds; `0` when the role was already resident, present only on a local llama route -- chat included, not just completions/FIM. A cold container start (first request, or a preset change that forces a recreate) is not counted here -- it still shows up in the request's total latency |
| `x-engined-start-ms` | the milliseconds this call spent launching a llama container that was down; present only on the call that launched it, absent when the container was already up or another call was already starting it                                                                                                                                                                                     |

For a chain, these name whichever hop actually answered — the second hop of
a fallover, not the first one that failed. For a streamed reply they are set
before the body starts, since a header cannot follow the bytes it describes;
they still name the hop that is streaming. They carry no request or response
content, only the address, upstream, egress, chain name and cost that
provenance already records. They are absent on any reply where no route
answered — an exhausted chain, a refusal before dispatch, or an egress
ceiling that leaves no hop to try.

A streamed reply from a local llama route (chat or completions) that the
caller stops reading is cut after `stream_stall_seconds` (default 60,
[configuration.md](configuration.md)): the stream ends in an error, the slot
is released, and provenance records `client stalled`. The clock runs only
while output the door already holds sits unread, so a model that takes
minutes to load, to process a long prompt, or between tokens never trips it;
only a caller that stops pulling does, and only once the socket's own buffer
(a few MB) has filled. Nothing else streams under this rule: comfy renders,
images, speech, transcription and agentic runs are untouched.

An agentic hop's own cost is known only once its process exits, which for a
streamed reply is after `x-engined-cost-usd` has already gone out headerless.
That reply's final SSE chunk carries it instead, as an `engined` object beside
the chunk's own `choices`: `{"id":"...","object":"chat.completion.chunk",
"choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"engined":
{"cost_usd":0.0123}}`. Absent under the same rule as the header: no cost
reported, no field.

## Engine state

`GET /engined/v1/engines` is the whole operator surface. A running engine also
reports `superseded` when its container was started under a config generation
`reload` has since replaced — the value is the literal call that brings it
forward, and nothing acts on it automatically, because restarting an engine
reloads whatever it had resident over an edit that may not have named it. It is
absent on anything not running, and on a running engine still on the config in
force.

Each engine reports its
`state` and — when it cannot run — `unavailable` plus the literal command that
fixes it: `docker pull …`, `docker build …`, or a `secret-tool store` line for
a missing key. There is no `private_url` on this wire: where a managed
container happens to listen is the door's own business, never a caller's —
see [comfy](#comfy) below for what that means for the one engine with an
API of its own.

The response carries a `contract` number, bumped when a field is **removed**,
a state renamed, or a route's meaning altered — never for a field added. A
consumer that ignores fields it does not know keeps working across an
addition, so bumping for one would spend the signal that tells it when
something it already reads has changed underneath it.

### What an engine can take

Four optional fields, each absent when engined does not know the value --
absent is never zero, never "unlimited" and never "none":

| Field            | Engines                             | Value                                                                                                                                                                                                                                                                                                                                                                                                         | Absent when                                                                                                                                |
| ---------------- | ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `max_concurrent` | `comfy`, `tts`, local `openai-http` | integer, how many requests run at once; the rest wait. `comfy`: 1, the submission gate that keeps one prompt in the container. `tts`: 1, the one process-wide lock every shipped TTS server holds around synthesis. A local llama engine: its most generous route's `parallel` (a route's own key beats the engine's; `-1` or unset is llama.cpp's four slots), the per-model ceiling the door admits against | a remote `openai-http` engine, a spec-less `tts` engine (someone else's server), `stt`, an agent CLI, a llama engine with no enabled route |
| `languages`      | `tts`                               | string array of BCP-47 codes, verbatim from the engine's `languages` in [config.toml](configuration.md). The shipped TTS servers expose no endpoint that lists them, so config is the only source                                                                                                                                                                                                             | the engine declares no `languages`                                                                                                         |
| `output`         | `comfy`                             | `["image"]`, `["video"]` or both: `image` when ComfyUI has a `SaveImage` node, `video` when it has `SaveVideo` or `VHS_VideoCombine`, asked of ComfyUI's `/object_info` node by node                                                                                                                                                                                                                          | comfy is not running, or has not yet answered (the first poll after a start, within 15 seconds)                                            |
| `checkpoints`    | `comfy`                             | `{image: [...], video: [...]}`: the names `CheckpointLoaderSimple` and `UNETLoader` list, sorted. ComfyUI lists image and video weights together, so the split is by file name: a name containing `wan`, `ltx`, `ltxv`, `svd`, `mochi`, `cogvideo`, `animatediff` or `video` as a word is `video`, the rest `image`. Treat it as a best reading, and check a model that matters                               | same as `output`                                                                                                                           |

The listing never starts comfy and never waits on it: `output` and `checkpoints`
come from a cache the container's own queue poll refills while it runs (at most
every five minutes), and are dropped when it stops.

An engine, upstream, route or chain carrying `disable = true`
([configuration.md](configuration.md#turning-something-off)) is listed here
too, carrying `disabled: true` and `state: "unavailable"`. Nothing was probed
to establish that state -- no docker call, no keyring lookup, no version proof
-- and its `fix` is the config edit that turns it back on. It is listed rather
than omitted because "turned off here" and "gone from the config" are
different answers to an operator staring at this route. An address naming a
disabled engine is a 400 on `POST /engined/v1/start` and on every dispatch
endpoint, and `GET /openai/v1/models` does not advertise it.

A running engine also reports `active_leases`: the requests holding it open
right now. The audio engines serialize every request on one process-wide lock
inside the container, so a second caller simply waits; this count is how that
wait becomes visible from outside. While a hold stands, the same listing
reports `held_until`, the ISO-8601 instant it lapses, and omits the field once
the hold has ended. A running engine with no leases and an idle-stop timer
armed also reports `idle_until`, the ISO-8601 instant that stop is due. The
field is omitted when the timer is cancelled, a lease is held, or the engine
is not running. A stop that fails and re-arms reports the new instant.

`POST /openai/v1/audio/speech` buffers by default and returns a complete `audio/wav`.
With `"stream": true` it returns `audio/L16; rate=<engine's own rate>;
channels=1` — signed 16-bit little-endian mono, forwarded as each piece is
synthesized. PCM rather than a WAV because a WAV header carries a length
nothing knows until synthesis ends; the rate and encoding ride in the content
type instead.

**Read the rate off the content type of the reply you got.** It
is not the same for every engine — kokoro synthesizes at 24000 and piper's
voice at 22050 — and a caller that assumes one plays the other 8.8% fast and
sharp. A mid-stream failure ends the stream rather than changing a status code
that has already been sent, so a caller sees short audio.

Only an engine that implements chunking can be streamed: kokoro and piper do,
and chatterbox-multi and chatterbox-en do not — a single blocking `generate()` has
no piece to forward before the last one. A request that streams one of those
gets a 502 saying the engine streamed no audio, sent before any header is
committed, rather than a 200 whose body never arrives.

**Ask, rather than hardcoding that list.** Every engine in
`GET /engined/v1/engines` carries `streaming`, a boolean saying whether it can serve a
streamed request -- chunked audio from a `tts` app, per-segment transcript
frames from `whisper`, SSE from an `openai-http` server, deltas from an agent
CLI's streamed output format -- declared in the engine's own `spec.toml` (see
[engines.md](engines.md)) and overridable per route. A consumer carrying its
own list of streaming engine ids is stale the moment engined gains one.
`comfy` reports `false`: its proxy is not a content endpoint. A remote-address
TTS or STT engine reports `false` — engined ships no remote dialect to stream
through.

An agentic hop with `"stream": true` is one `chat.completion.chunk` per text
delta the CLI prints, a terminal chunk with `finish_reason: "stop"`, then
`data: [DONE]`. The stream is only committed to once the CLI has printed
answer text: a refusal before that (missing `workdir`, a failed floor or
secret, an envelope that fails before its first delta) is still a plain
status, and a CLI that fails after its first delta ends the stream with an
error rather than a stop.

Agentic calls require `"workdir": "<existing directory>"`. They may set
`"research": true` to give claude web search without file tools; it is `false`
when absent, and agents without that floor refuse it.

**How much this buys depends on the text.** Kokoro's pipeline splits on
newlines, not sentences: newline-separated lines stream as separate chunks,
while a single multi-sentence paragraph is one chunk and streams no earlier than
buffering would. A
caller that wants early audio should send its text newline-separated. Making
the engine split on sentences instead would change how it reads across
sentence boundaries, so it is not done here. Piper splits on sentences itself,
so its chunk boundaries follow the text's punctuation and need nothing from
the caller.

`POST /engined/v1/start` takes `{ "model": "<address or chain name>" }` — an
engine id is not a place, so there is no per-engine sibling of this route. A
chain name warms its first hop only: warming exists to avoid a cold first
turn, and starting every hop would spin up containers for requests the first
hop is going to answer. A bare `@/<model>` address warms every route offering
that model, since one address can name more than one engine there; the two-
and three-segment forms are already engine-specific and warm exactly one.

Response rows are `{address, engine, upstream, state, started, keep_until?, fix?}` — never
a `url`: reaching an engine is a separate request to the door, by address,
and this verb only answers what state it is in. `started` is `true` only when
this call is the one that launched the engine, `false` when it was already
running -- the field a caller polling for "is it warming" can read once
instead of hitting `/openai/v1/models` on a loop.

`keep_for_seconds` (optional, at least 1, capped at the hold ceiling of 3600)
defers idle-stop for each running local engine the address resolves to until
that many seconds from now, and the row then carries `keep_until`, an ISO
instant. A later call extends the deferral and a shorter one never shortens
it; one call per presence window replaces a caller-side re-warm timer. It
holds one lease, so idle-stop re-arms from the engine's `idle_stop_seconds`
once the instant passes.

On a llama route this loads the named
GGUF, so the first real request does not pay the cold load. The warm goes
through the ordinary lease, so it cannot jump the queue or hold a role against
anyone; it is released immediately and idle-stop is armed as usual. It is a
head start, not a pin. `keep_resident` in [configuration.md](configuration.md)
is what makes residency survive.

A llama engine additionally reports `roles`, one entry per role that is doing
something: `{ role, active, waiting, model? }`.

|                                              |                                                                                                                                        |
| -------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `model` when `active` > 0                    | the resident GGUF id                                                                                                                   |
| `model` when `active` is 0 and `waiting` > 0 | the head-of-queue model id — the GGUF the next caller asked for, before anything is resident                                           |
| both zero                                    | the role is omitted, so `model` is too                                                                                                 |
| loaded with waiters                          | keeps reporting the resident id, not the queue head                                                                                    |
| vs `active_leases`                           | that one counts the whole container; this one counts a single role's occupancy                                                         |
| `waiting`                                    | requests queued behind a resident model that has to be swapped out before theirs can load                                              |
| vs `state`                                   | the difference between "the model is still loading" and "three requests are ahead of you", which `state` alone cannot express          |
| empty                                        | a role with nothing running and nothing queued is omitted rather than reported as zero; a kind with no roles carries no `roles` at all |

### Vocab-only tokenize

`POST /engined/v1/tokenize` takes `{ "model": "@/engine/model", "content": "<text>" }`
and answers `{ "tokens": <count> }` — a token count read straight off the
route's own GGUF vocab, never by starting the engine or loading its weights.
This is what a caller wanting an accurate count for a route's model should
use instead of `/engined/v1/engines/:id/tokenize`: that one proxies to
llama-server, which in router mode has to load the model just to answer.

Only reachable for a local route whose GGUF uses byte-level BPE
(`tokenizer.ggml.model = "gpt2"`) with a pretokenizer this door knows how to
split — `qwen2`, `qwen35` and `gpt2` today, read off `tokenizer.ggml.pre`. A
route that qualifies advertises `/engined/v1/tokenize` and
`/engined/v1/detokenize` in its `GET /openai/v1/models` row's `serves`; naming
a route that does not (a remote route, a non-BPE vocab, or an unrecognized
pretokenizer) is a 400 naming why.

`POST /engined/v1/detokenize` takes `{ "model": "@/engine/model", "tokens": [<id>, ...] }`
— the `tokens` array, not a second id field name — and answers
`{ "content": "<text>" }`. The text is the join of the pieces those ids name,
byte-decoded; it may not equal the original `content` (leading spaces, special
tokens). The same 4 MiChar-class cap applies as an id count. Neither verb
starts an engine or loads weights.

The count does not add a BOS/EOS token (matching llama-server's own
`/tokenize`, which defaults `add_special` to `false`), and it does not run
`messages`/chat-template expansion — only `content`, tokenized as literal
text. A `content` string containing a literal special-token marker (e.g.
`<|im_start|>`) is counted as ordinary text here, where llama-server's
`parse_special` default would instead recognize it as one token; this only
differs from llama-server's own count on that one shape of input.

### Fill-in-the-middle

`POST /openai/v1/completions` is the legacy OpenAI completions shape, mapped
onto llama-server's own `/infill`: a caller sends `prompt`/`suffix` instead of
one contiguous text, and the model fills the gap between them rather than
continuing off the end.

```sh
curl -s localhost:29200/openai/v1/completions -H 'content-type: application/json' \
  -d '{"model":"@/llama/ornith","prompt":"def add(a, b):\n    ","suffix":"\n\nprint(add(1, 2))\n","max_tokens":16}'
```

Only a local llama route that opted in with `fim = true`
([configuration.md](configuration.md)) can answer it; every other address is
refused with the door's normal 4xx before dispatch, and `GET
/openai/v1/models` advertises `/openai/v1/completions` in such a row's
`serves`. There is no chain support: nothing has asked for FIM fallback
across models, and a second engine's own native completion shape has nothing
here to test it against.

| Field                                         | Meaning                                                                                                                     |
| --------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `prompt`                                      | the text before the gap; forwarded as `input_prefix`                                                                        |
| `suffix`                                      | the text after the gap; forwarded as `input_suffix`                                                                         |
| `extra`                                       | not an OpenAI field: `[{filename, text}]`, neighbouring-file context forwarded to llama-server's own `input_extra` verbatim |
| `max_tokens`, `temperature`, `stop`, `stream` | forwarded under llama-server's own names (`max_tokens` as `n_predict`)                                                      |

The reply is the OpenAI legacy `text_completion` envelope (`choices[0].text`,
`finish_reason`, `usage` once generation ends) whether buffered or streamed —
llama-server's own frames and SSE shape never reach the caller. The weekly
`engined-probe` sends one real fill against every route advertising `fim` and
fails on a non-2xx.

## Translations

**Not production-safe.** `POST /openai/v1/audio/translations` is the
transcriptions verb with one field added: whisper is asked to render the
speech as English. Same multipart upload, same `prompt` and `response_format`.

|              |                                                                                                                                                                                         |
| ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Default      | omit `translate`; an omitted key and `translate = false` do not serve this path                                                                                                         |
| Opt-in       | `translate = true` is explicit; opting in does not mean the English is right                                                                                                            |
| Consumer     | must not treat this path as safe without that opt-in; the opt-in accepts the failure rather than fixing it. Check the verb against speech you understand before wiring a consumer to it |
| Weekly probe | checks only that a route which did not opt in refuses the path; it cannot tell a fluent wrong translation from a right one                                                              |
| Placement    | quality, the multilingual `medium` route, and the recorded failure are in `AGENTS.md`                                                                                                   |

`GET /openai/v1/models` reports `translate: true` on a route that opted in.
That field, and a `serves` entry for this path, mean the route accepts the
verb. They are not a quality claim.

Which routes may opt in is a property of the weights, not of the engine. An
English-only model handed the translate flag does not fail — it transcribes,
and returns something that reads like a translation. A route that has not
opted in **does not serve this path**: the refusal is a 400 naming the
address, before any audio is decoded.

```sh
curl -s localhost:29200/openai/v1/audio/translations \
  --form-string model=@/whisper/medium -F file=@clip.wav
```

`--form-string` for the model, not `-F`: an address begins `@/`, which `-F`
reads as "upload this file". Only `file=@clip.wav` wants that.

`@/whisper/medium.en` on that same call is a 400 saying it does not serve the
endpoint — it is English-only, and the config says so.

No `language` field: translation targets English, and the source language is
whisper's own to detect. `stream=true` is the same NDJSON as transcriptions:
the wrapper receives `translate` on the provisional decode and on the terminal
multipart. A 200 from that path is still not a claim the English is right.

## Rerank

`POST /openai/v1/rerank` scores a caller's own documents against one query,
which is the second stage of a retrieval pipeline whose first stage is
`/openai/v1/embeddings`. It reaches a `role = "rerank"` route the same way
every other model-routed verb reaches its own: the body's `model` string, an
`@/engine/model` address like any other.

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

Results come back **ordered best-first**, and `index` is into the array as
sent -- so the caller maps them onto its own list rather than trusting the
text to come back unchanged. Scores are the engine's own and carry no fixed
scale: they order documents _within one response_ and mean nothing compared
across calls, models, or engines. Measured on Qwen3-Reranker-0.6B-seq-cls,
one relevant document among three scored 0.907 against 7.8e-11 and 4.9e-11,
so the separation is wide rather than marginal.

On llama the model must be a **sequence-classification** conversion
(`-seq-cls`): llama.cpp reranks through a rank head the stock Qwen3-Reranker
export does not carry.

The body is forwarded to the engine untouched past `model`, so any field that
engine reads reaches it. Chains do not serve this verb — a chain name here is
a 400 naming the endpoint, the same answer embeddings gives.

A rerank route is one resident GGUF on its own role, so a reranker, an
embedder and a chat model are all resident at once without evicting each
other. On llama that role needs `rerank = true` in its `[route.args]`; without
it the child answers 501 naming the flag it was started without.

## Images

`POST /openai/v1/images/generations` is the one OpenAI-shaped verb a comfy
engine answers, for the caller that wants a prompt turned into an image and
should not have to learn a workflow format to get one.

```sh
curl -s localhost:29200/openai/v1/images/generations \
  -H 'content-type: application/json' \
  -d '{"model":"@/comfy/local","prompt":"a red cube on a white table","size":"512x512"}' \
  | jq -r '.data[0].b64_json' | base64 -d > cube.png
```

| Field             | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `prompt`          | required, non-empty                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `size`            | `<width>x<height>`, default `1024x1024`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `n`               | 1–10, default 1. One render each, with consecutive seeds — the door submits one prompt at a time, so `n` images take `n` renders' worth of wall clock                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `negative_prompt` | not an OpenAI field, forwarded because a caller driving a diffusion model has no other way to say it                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `seed`            | honoured when given; random otherwise, so asking twice is not the same image                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `response_format` | `b64_json` (the default, and the historical behaviour) or `url`. `"url"` stores each render under the door's own state directory and answers `data[].url` built from this request's `Host`, so a TLS bridge's public name is what the caller fetches. `GET /engined/v1/images/<id>` returns the bytes (`Content-Type` from the suffix) until the store evicts them. The id is unguessable and a string that is not one this door issued — including a path — is 404. The store keeps 64 renders, 256 MiB, for seven days from write (not from last GET), then drops oldest-first. |

```sh
curl -s localhost:29200/openai/v1/images/generations \
  -H 'content-type: application/json' \
  -d '{"model":"@/comfy/local","prompt":"a red cube on a white table","size":"512x512","response_format":"url"}'
```

The reply is `b64_json` unless the caller asked for `url`. There is no address into the container's shared output directory: a URL this door hands out is one it stored and will serve itself.

A client that sends `Accept: text/event-stream` receives server-sent events while the picture renders, on this path and on `POST /openai/v1/images/edits`. Any other request is the single JSON body above. A request refused before rendering (an empty prompt, a bad size, a missing checkpoint) is still that JSON error. Once the stream has started, a failure is an `error` event whose `data` is the same error object, and the response status is 200 because the headers have already gone out. Hanging up still cancels the wait.

| event      | data                                                                                                                                                                                                                                                        |
| ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `progress` | a sampler step the container already reported: `value`, `max`, and when present `node` and `prompt_id`                                                                                                                                                      |
| `preview`  | one preview frame already in hand: `bytes`, and `format` (`jpeg` or `png`) when the frame says which. `image` is the base64 of that frame only when it is at most 32 KiB; a larger frame stays metadata, because the final event carries the rendered image |
| `image`    | the same JSON body this endpoint returns without the stream                                                                                                                                                                                                 |
| `error`    | the same error object a JSON failure would have returned                                                                                                                                                                                                    |

```sh
curl -N localhost:29200/openai/v1/images/generations \
  -H 'accept: text/event-stream' -H 'content-type: application/json' \
  -d '{"model":"@/comfy/local","prompt":"a red cube on a white table","size":"512x512"}'
```

**It does not replace the mediated proxy below, and is not meant to.** A node
graph, a custom sampler, an upscale chain, a video job — none of those is
expressible as an OpenAI image request. A consumer that needs them speaks comfy
through `/engined/v1/comfy/...` exactly as before; this verb is the simple case
given one shape.

The graph it renders ships with the engine (`images_workflow` in
`engines/comfy/spec.toml`), because a mis-wired node fails silently — a black
image, or a shape error from inside comfy naming a node rather than the graph.
Which checkpoints it loads is install-specific and comes from the comfy route's
`[route.args]` (`unet`, `clip`, `clip_type`, `vae`); a missing one is a 400
naming it, never a bad render.

**An image request cannot name a chain.** A second engine's render is a
different image, not a retry of the first, so there is nothing a fallback could
hand the caller that answers the request they made. That holds for both verbs.

### Editing an image

`POST /openai/v1/images/edits` is the same render started from the caller's own
image rather than an empty latent. Multipart, not JSON, because the image _is_
the request — base64 inside a JSON body would be a third bigger on the wire and
held twice in memory to decode.

```sh
curl -s localhost:29200/openai/v1/images/edits \
  --form-string model=@/comfy/local -F image=@cube.png \
  --form-string 'prompt=a deep blue cube on a white table' \
  | jq -r '.data[0].b64_json' | base64 -d > blue-cube.png
```

**`--form-string`, not `-F`, for every field but the image.** An address
begins `@/`, and `-F` reads a leading `@` as "upload this file" -- so
`-F model=@/comfy/local` sends curl looking for a file called `/comfy/local`
and it exits 26 without sending anything. Only `image=@cube.png` wants that
behaviour. The same applies to the translations verb above.

`prompt`, `n`, `negative_prompt`, `seed` and `response_format` mean what they do above.

| Field     | Meaning                                                                                                                                                     |
| --------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `image`   | required: the image to start from, at most 32 MiB; past that is 413                                                                                         |
| `denoise` | how much of the input the sampler discards, greater than 0 and at most 1; default 0.9. At 1.0 nothing of the input survives, which is `/images/generations` |

**No `size`.** The input's own dimensions are the output's — scaling here would
silently resize what a caller handed over, and a caller who wants another size
can send another image.

Measured on Chroma1-HD, a red cube asked to become blue: at 0.6 and 0.75 the
cube stayed red -- the input dominates and the prompt has no visible effect --
and at 0.9 it turned blue with the composition still recognisably the input's.
Hence that default. The ladder is this checkpoint's, so re-check it against
your own rather than assuming a low denoise still honours a prompt.

The door uploads the image into the container's own input directory before
submitting, because a container reads only what was handed to it: a path from
the caller would name nothing. The graph is `images_edit_workflow` in the same
spec, a separate file from the generation graph for the same reason the
generation graph ships at all — the wiring is the half that fails silently.

## Comfy

Comfy is a **modelless** engine, addressed only as `@/comfy/local`, with no
one-segment or three-segment form. It is reached entirely through a mediated
proxy under `/engined/v1/comfy/:engine/:upstream/...`, never at a raw
container address: every real caller's `object_info`, `prompt`, `upload/image`,
`view`, `ws`, `history/:promptId`, `POST /history` and `queue` calls forward through this door,
by address, resolved to the running container's own host:port on the door's
side only. This is what keeps every control this project has -- call
recording, egress ceilings, and later a budget -- in one place: a consumer
holding a raw container address routes around all of it, so none is ever
handed out.

`GET /view` and `POST /queue` are mediated against what this door has actually
seen pass through the proxy -- the `prompt_id`s `POST /prompt` returned and the
output filenames a completed `/history` read surfaced for them -- rather than
against anything a caller merely claims, since Comfy's output directory is
shared and a caller-supplied filename must never become a URL on its own say-so.

`POST /upload/image` stores the image under a namespaced filename in the
container's input directory, or in its temp directory (emptied on every Comfy
start, and a tmpfs so it never touches the host disk) when the form's `type`
is `temp`, for a caller that must leave nothing behind. Any other `type`, and
every `subfolder` and `overwrite`, is pinned.

`POST /history` is the door's own erase verb for a caller that must leave
nothing behind after a finished run. The body is `{"delete": [promptId, ...],
"uploads": [name, ...]}` — both arrays optional. Only prompt ids this door
bound for this caller are forwarded to ComfyUI as `POST /history {"delete":
[...]}`; the rest are dropped. For each kept id the door deletes every bound
`type=temp` output from the container's temp directory, then drops the
binding, so a later `GET /view` for those files is refused. `uploads` names
are deleted from that same temp directory only when this origin uploaded them
with `type=temp`; every other name is dropped. The 200 is `{"deleted":
[promptIds], "uploads": [names]}` naming only what was actually erased. A
body that is not that shape is 400. File names passed to the container come
from this door's own records, never from the caller's string.

`POST /cancel` is the door's own verb rather than a forwarded one, and the
reason comfy's `/interrupt` is never forwarded at all: `/interrupt` stops
whatever the container is currently processing and carries no id to scope it.
A caller sends `{"prompt_id": "<id>"}` — an id this door bound through
`POST /prompt`, or the call is a 404 — and the door reads the container's queue
itself, never handing that ledger out, to decide what to do with it. A success
is `{prompt_id, cancelled}`, where `cancelled` reports what the container
actually did rather than what was asked of it; anything the container refused
is a 502 carrying comfy's own status, never a `cancelled` the door did not
perform.

| Reply                                                             | Meaning                                                                 |
| ----------------------------------------------------------------- | ----------------------------------------------------------------------- |
| 200 `{"cancelled": "running"}`                                    | the prompt was the one executing, and it was interrupted                |
| 200 `{"cancelled": "pending"}`                                    | it was still queued, and was dropped without an interrupt               |
| 200 `{"cancelled": "finished"}`                                   | there was nothing left to stop, and nothing was sent                    |
| 502 `comfy queue could not be read`                               | the queue did not answer as one, so nothing was proven and nothing sent |
| 502 `comfy refused to interrupt "<id>" (http <status>)`           | the prompt was the running one and is running still                     |
| 502 `comfy refused to drop "<id>" from its queue (http <status>)` | the prompt was pending and is queued still                              |

The distinction is what a caller polling `/history` needs to read next — only a
`running` cancel truncates work already done. Neither reply can be wrong about
what the container did:

- A `pending` cancel is confirmed by a second queue read after the delete,
  because comfy answers 200 to a delete that removed nothing. A prompt that
  started rendering in that window is interrupted and reported `running`.
- A `running` cancel sends comfy's unscoped `/interrupt`, which is safe here
  only because **this door keeps one prompt in a comfy container at a time**.
  `POST /prompt` waits for the container's queue to drain before it forwards,
  so nothing is ever queued behind the running job to inherit the GPU from it.
  An interrupt that arrives after the prompt finished stops nothing at all.
- A caller aborting `POST /prompt` after the door has forwarded it fires this
  same gated cancel, so the GPU prompt stops rather than running on with
  nobody waiting.

That gate is the one behaviour change a comfy consumer sees. The GPU was
serial either way; what changes is where the caller waits, and that the door
can now say what is running:

| Container state                           | What `POST /prompt` does                                                                                                      |
| ----------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| free (the ordinary case on a one-GPU box) | forwards immediately, answers with comfy's own `prompt_id`, exactly as before                                                 |
| render in flight                          | holds until it ends rather than returning an id for a job queued behind it — the wait moves from comfy's queue to the request |

A container that has not drained inside the engine's `drain_timeout_seconds`
(15 minutes by default) answers 503 naming the engine and that key, rather
than holding the request forever.

The binding table those verbs read is bounded twice, by **age** and by
**count**. A binding is served for **seven days** from the moment its prompt was
submitted — not from the last time anyone polled it, so a consumer cannot hold
one open by polling — and the door keeps at most the 1000 most recent across
every comfy engine and caller, in memory and on disk, evicting oldest-first
past that. Both survive a door restart.

The age is the bound a consumer can plan around: fetch an output within a week
of producing it. The count is a bound on the table rather than on any one
binding, so on a busy box it can drop something younger than that. Past either,
`GET /view` refuses an output this door itself produced and `/cancel` and
`POST /queue` 404 an id they once knew, so an old filename is not a durable
URL.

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

`model_reported` is the id the engine echoed in its body; `model_resident` is
read from that engine's own `GET /openai/v1/models`. They answer different questions
— one proves the request reached the engine, the other names the GGUF that
actually served it — and one silently standing in for the other defeats the
point.

A streamed call's line is deferred until the stream ends, so a mid-body
disconnect lands as that attempt's failure rather than vanishing.

### What a call cost

`usage` on an attempt is what that engine reported, copied rather than
derived: `prompt_tokens`, `completion_tokens`, `total_tokens`, and `cost_usd`,
each present only if the engine sent it.

`cost_usd` appears where the thing that ran worked the price out itself, which
in practice means the agentic CLIs. It is never engined multiplying tokens by
a rate card: no rate card lives in this repo, and one that did would be wrong
the week a provider repriced.

That is also why an agentic attempt can carry a cost and no `prompt_tokens`:
claude splits its input side across three cache tiers that bill at different
rates (measured 2 / 21863 / 9869 on a four-token reply), so their sum is not a
prompt size worth charging against, while `total_cost_usd` is exactly the
figure the question wants. Summing these lines is how you find what a month
on a paid upstream came to, and which consumer spent it — nothing else on the
box records it.

Read the absences, because a sum that treats them as zero is wrong:

- **`"streamed": true` and no `usage`** — the upstream stated no cost in its
  frames. For an OpenAI-shaped one that means the caller did not send
  `stream_options: {"include_usage": true}`, which is the only thing that puts
  a usage frame in a streamed reply. Cost unknown, not zero — and the fix is
  the consumer's one-line change, not engined's: the door forwards a chat body
  untouched and will not add fields to a caller's request.
- **no `usage` and a `version`** — an agentic hop whose CLI stated nothing.
  The three shipped CLIs do state their own accounting, each in its own
  spelling, and all three are read: claude's `usage.output_tokens` plus
  `total_cost_usd`, opencode's `part.tokens` plus `part.cost` off its
  `step_finish` event, cursor's camelCase `usage.outputTokens`. Each was
  captured from a real run rather than guessed.
- **no `usage`, no `version`, not streamed** — the engine genuinely reported
  nothing. Every whisper transcription is this: whisper-server reports no
  usage, and the audio verbs are not token-billed anyway.

A streamed reply's `usage` is read out of the frames themselves, at the end,
where an upstream states the total — the provenance line for one is already
deferred until the stream ends, so the figure is there by the time the line is
written. The last usage frame wins, so an upstream restating a running total
ends on the total. A stream that dies after stating its cost still records it:
what was spent before it died was spent.

A field the engine sent as a non-number is dropped rather than coerced, so
every number on these lines came from the engine as a number. That is also why
a local llama stream can show no `usage` while plainly having done work:
measured on b10637, it reports token counts in a `timings` object instead, and
with a prefix-cache hit `timings.prompt_n` is only the uncached remainder
(`prompt_n: 4` against `usage.prompt_tokens: 12`). Deriving a figure from it
would be engined's arithmetic rather than the engine's answer, and llama is
the local engine no budget is counting.

engined enforces no ceiling. The provenance line is the per-call record;
`journalctl --user -u engined` is its query. `GET /engined/v1/usage` (below)
keeps a running per-day, per-route total folded from the same lines, but
carries no request content or id -- for that, journald is still the query.

## Usage

`GET /engined/v1/usage?days=N` (default 7, max 90; a non-positive or
non-integer `days` is a 400) returns per-day, per-route totals folded from the
same call records provenance emits (day files older
than 90 days are deleted on the periodic flush):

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

`duration_ms_max` is the slowest single attempt, and `queue_ms` sums the local
llama lease wait (`x-engined-queue-ms`) over the attempts that reported one,
absent when none did -- so a mean of `duration_ms` is no longer all there is to
read. Provenance attempts carry `queue_ms` and, for the call that launched a
downed container, `start_ms`. Neither is folded for a day written before this.

`route` is `engine` alone for a modelless or agentic route, `engine/model`
otherwise -- not the `@/...` address `GET /openai/v1/models` uses, since a
sibling route sharing one `(engine, model)` pair across upstreams is folded
into the same total rather than kept apart. `prompt_tokens`, `completion_tokens`
and `cost_usd` are summed only across the attempts that reported them and are
absent, never a fabricated zero, when none did -- the same absence rule
provenance itself follows. `egress` is the most recently observed category for
that route, not a sum. Counters, never raw records: no request content and no
request id are ever kept.

`date` is a UTC calendar date, so a day rolls over at 00:00 UTC, not local midnight.

Persisted as one JSON file per day under engined's state directory, held in
memory and flushed to disk on an interval (at most every 10s) and on shutdown
-- a read always answers from memory, and the file is only a restart's
durability backstop. A day's file that is missing or fails to parse starts
that day fresh rather than failing the request.
