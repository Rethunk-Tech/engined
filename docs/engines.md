# Engines

Every engine engined launches is a directory at `engines/<id>/` holding a
`spec.toml`, the Dockerfile when the image is built locally, and any file the
container mounts. `config.toml` names the engine and supplies only what varies by
install ([configuration.md](configuration.md)).

## Container images (AMD Strix Halo / gfx1151, ROCm 7.2+)

Each engine has its own two-stage Dockerfile, so build tools never reach the
runtime image. The two chatterbox images build one
`engines/chatterbox-shared/Dockerfile` twice with different `--build-arg`s.

A baked wrapper edit (`app.py`, the Dockerfile) is live only after a rebuild plus
`docker rm -f engined-<id> engined-<id>.proxy`: a running container keeps the old
image, and `scripts/install.sh` redeploys the daemon, never engine images. Rebuild
with the `docker build` line a missing image reports as its fix (it carries the
spec's `--build-context` and `--build-arg`), then probe through the door rather
than trusting the exit code. The torch images share one torch-venv stage (see
`AGENTS.md`), so changing it or an `engines/torch/` lock re-downloads ROCm torch
(~6 GB) for all of them. Never rebuild speculatively.

### llama.cpp

`engines/llama/`, image `engined-llama-cpp:local`. Builds `llama-server` from a
pinned commit of the [PrismML-Eng/llama.cpp](https://github.com/PrismML-Eng/llama.cpp)
fork (MIT) for its faster decode. Vulkan ties a ROCm build's prefill and decodes
faster. It needs only `/dev/dri` (no `/dev/kfd`), native gfx1151 with no ROCm
GFX-version override. ~938 MB.

### ComfyUI

`engines/comfy/`. Answers `POST /openai/v1/images/generations` from the graph it
ships (`text-to-image.json`), and what that graph cannot express goes through the
mediated proxy ([http-api.md](http-api.md#images)). Builds on the shared torch-venv
stage: plain Ubuntu plus the official PyTorch ROCm wheels, which bundle their own
ROCm runtime, so `rocm/pytorch` adds only a second copy. ~14 GB, ~13 GB of it the
shared torch layer.

### Chatterbox Multilingual (`chatterbox-multi`)

`engines/chatterbox-multi/`. Follows ComfyUI's base. Installs `chatterbox-tts`
(devnen's `chatterbox-v2` fork, which carries gfx1151 dtype fixes) with `--no-deps`,
then its runtime dependencies at versions that work on Python 3.12 / torch 2.13: its
own `pyproject.toml` pins `numpy<1.26` (no Python 3.12 wheel) and `torch==2.5.1`,
neither usable. ~15 GB, nearly all shared; weights live in models_dir. Runs
`ChatterboxMultilingualTTS`, whose `generate()` requires `language_id`.

### Chatterbox Turbo (`chatterbox-en`)

`engines/chatterbox-en/`. Same base, with the `ResembleAI/chatterbox-turbo`
checkpoint, whose diffusion decoder runs one step against the multilingual model's
ten. `ChatterboxTurboTTS.generate()` takes no language, so it is English only (other
languages come out as babble). It is the only chatterbox faster than realtime here,
and its output is markedly quieter (peak ~0.4 against 0.9), so a consumer switching
between them hears a level change.

`MIOPEN_FIND_MODE=FAST` (`engines/chatterbox-shared/Dockerfile`) roughly halves
synthesis time: MIOpen's default search falls back to `GemmFwdRest` for the vocoder's
convolutions, and FAST skips it. Float16 or bfloat16 autocast is slower on this box,
and fewer `n_cfm_timesteps` clips the output.

### Relative TTS speed

Piper and kokoro run tens of times faster than realtime, chatterbox-en a little
faster, chatterbox-multi a little slower. These are ceilings for long input with
nothing else on the GPU: a short reply pays a fixed per-request cost (piper ~11-20x
on a one-line reply), and a second engine synthesizing at once costs 10-30%. An idle
resident engine costs nothing.

### Kokoro

`engines/kokoro/`. Follows ComfyUI's base and takes the full GPU flags (`/dev/kfd`,
`/dev/dri`, `video`), not llama's Vulkan-only pair. Ported from the fleet Comfy ROCm
image, not the vendored `ghcr.io/remsky` image: that one speaks `/v1/audio/speech`
natively, while the audio door already translates the NDJSON `/v1/tts` contract this
build speaks, and taking it would need a second path through a door meant to have
one. Weights come from models_dir. Fixed voice packs only, no cloning.

As a ROCm engine it contends for the single GPU with ComfyUI and llama.cpp; piper is
the CPU voice for speech while a large GGUF stays resident.

Kokoro yields one array per sentence, so with `chunks: true` first audio waits on
the first sentence. MIOpen JIT-compiles a kernel the first time the decoder sees an
exact frame count, so the startup warm-up sweeps the practical range of shapes and
the text encoder pads input to `_INPUT_ID_BUCKET` buckets (`engines/kokoro/app.py`).

### Piper

`engines/piper/`. The one engine with no GPU flags: an ONNX voice small enough for
onnxruntime's CPU provider. ~0.5 GB. The default voice is baked at build time. With a
`models_dir`, a route's `filename` names another voice there (the `.onnx` with its
`.onnx.json` beside it; any voice from huggingface.co/rhasspy/piper-voices works) and
the start loads it, patching a copy for word timings as the build does for the baked
one.

It synthesizes at **22050 Hz**, not kokoro's 24000. Nothing inside a WAV cares, but a
streamed `audio/L16` reply has only the content type to say so ([http-api.md](http-api.md)).

### Whisper (`whisper`, routes `medium.en` and `small.en`)

`engines/whisper/`, running `engined-whisper:local`: a two-line Dockerfile over a
pinned `ghcr.io/ggml-org/whisper.cpp` digest, adding the `EXPOSE` the upstream image
omits and port discovery requires. It is one engine with two model-bearing routes
(same image, same `models_dir`, differing in the `-m` weights file), so switching
routes is a stop-and-restart, refused with 409 while a transcription is in flight.

Each streaming request (`POST /v1/audio/transcriptions/stream`) spawns its own
`whisper-cli`, which loads its own copy of the model. `whisper_app.py` therefore runs
at most `WHISPER_MAX_CONCURRENT` at once (default 2) and queues up to
`WHISPER_MAX_QUEUE` more (default 8); past that a request gets `503`. Both are
container environment, set per engine with `[engine.env]`. A body over 256 MiB (the
door's upload limit) gets `413`.

The routes are a latency choice: `medium.en` (`ggml-medium.en-q8_0`) is the more
accurate, `small.en` (`ggml-small.en-q8_0`) about three times faster per clip.
`ggml-large-v3-turbo-q8_0` is not served: `medium.en` beats it on accuracy and
speed. Model load is negligible next to encode.

**Both routes are English-only.** Neither pins `-l` (language stays a per-request
field), but another language is still decoded by English-trained weights. Non-English
work belongs on the remote STT engine or a multilingual model this config does not
name. Both routes mount the same `models_dir`, so the Silero VAD model is one file.

## `streaming`, a spec key on every kind

Whether the engine can serve a streamed request:

| Kind / engine                              | Streams as                    | Notes                                                                   |
| ------------------------------------------ | ----------------------------- | ----------------------------------------------------------------------- |
| `tts` app                                  | per-chunk NDJSON frames       | `"stream": true` on `POST /openai/v1/audio/speech`                      |
| `openai-http` server, `llama`              | SSE                           |                                                                         |
| agent CLI (`claude`, `opencode`, `cursor`) | text deltas                   | `"stream": true` on `POST /openai/v1/chat/completions`                  |
| `piper`, `kokoro`                          | sentence by sentence          | from their own pipelines                                                |
| `chatterbox-multi`, `chatterbox-en`        | one `generate()` per sentence | first sentence's audio goes out while the rest samples                  |
| `whisper`                                  | one NDJSON frame per segment  | `"stream": "true"` on `POST /openai/v1/audio/transcriptions`; see below |
| `comfy`                                    | does not stream               | its proxy is not a content endpoint                                     |

Whisper's frames come from whisper.cpp's own new-segment callback, not a finished
transcript cut into pieces. The wrapper reaches the callback through whisper-cli,
because whisper-server buffers the whole body.

`streaming` lives in `spec.toml` because it is a property of the engine's app, not of
an install, and a `[[route]]` may override it for a provider tier that cannot chunk
what its siblings can. It is off unless a spec says otherwise: under-declaring costs
a caller early audio, over-declaring costs a 502 on every request.
`GET /engined/v1/engines` reports it per engine ([http-api.md](http-api.md)).

## Specs carry details that fail silently

Dropping any of these gives no error, just wrong behaviour, so they ship in the spec:

- Comfy's `--preview-method latent2rgb`; without it the relay's preview frames never
  arrive.
- Kokoro's entrypoint override; without it the image floods the log at debug level.
- Whisper's `--inference-path`, the only reason its routes are OpenAI-shaped.
- The agentic launch flags, which are the read-only guarantee itself.

## Vision fidelity (llama, Vulkan)

Two upstream Vulkan defects affect the vision role. One crashes llama-server;
engined applies its workaround (`no-mmproj-offload`, `engines/llama/spec.toml`).

The other has no workaround. **A vision request can return a confident, plausible,
wrong description of the image, with nothing in the response to signal it.** Three
live checks did not reproduce the fault; that is three data points, not a fix, and
the fault stays unproven for any image the probe did not build.

`src/probe.ts` is the regression for a silent mis-description of an image whose
content is known because this repo built it. `test/local/llama.test.ts` drives it
against the router, and `engined-probe.timer` runs `main.js --probe` weekly against
the live door for every vision address the model menu lists (found by `role`). Both
send a code-built image (no fixture to go stale) through the OpenAI chat verb as an
`image_url` data URI.

The image depends on the route's `vision` kind, since a vision role says an address
takes an image, not what its model does with one:

- `describe` gets a two-colour PNG and must name both halves **and their order**.
- `read` gets a fresh 8-digit string drawn by a 5x7 bitmap font and must read it
  back.

Asking either question of the other model fails a working one: a reading model like
PaddleOCR-VL reads characters, it does not describe scenes. A single flat colour
would be a weak probe, since a guess lands on it often; two halves in order is not
something guessing reaches. The verdict reads only those words and their order, so a
wrong scene that says red before blue passes. That is the check's limit.

A green result proves fidelity only for this GGUF, this mmproj build and this one
synthetic image. Re-check with your consumer's real images before trusting the role,
and again when the image, GGUF or mmproj changes. Until then the Vulkan fault is
unproven. The other roles carry no such caveat.

A failure is a failed unit with the reply in journald. With no vision route
configured the probe prints a line and exits clean, which proves nothing about
fidelity. A configured but `unavailable` vision route fails the probe: the run asked
it nothing, and a skip is not a pass.

The local tier is stricter: when `test/local/llama.test.ts` is going to drive the
container, no vision route throws before any test runs. A skipped tier
(`ENGINED_LOCAL` unset, image not built, config not loadable) also proves nothing about
the live model. The mis-description regression in that file does not need the model
(a cat, a single colour, an empty reply and the halves named backwards all fail
`visionVerdict`, and the prompt does not contain the answer words), is not behind the
container skip, and does not substitute for the live check.

## Occupancy

One resident model per role (`chat`, `vision`, `embedding`, `rerank`), with explicit
same-role unload rather than a GPU-wide semaphore. Each role has its own lane; the
lanes share a budget of `models_max` resident models. When fewer slots than roles are
in use, a cold role evicts the least recently used idle role, never one with requests
in flight, and waits in arrival order when every holder is busy. `models_max` is fatal
at parse if it drops below the number of distinct `keep_resident` roles. One resident
35B GGUF costs ~27 GiB of the 133 GB shared pool, and idle-stop returns it.
