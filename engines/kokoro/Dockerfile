# Kokoro-82M TTS, ROCm variant (gfx1151 / Strix Halo), self-built. Ported
# from the fleet kokoro ROCm image (read from source, not a
# summary) rather than pulling a vendored ghcr.io/remsky
# kokoro-fastapi image: that image speaks OpenAI's /v1/audio/speech
# natively, and engined's audio door already translates the native NDJSON
# /v1/tts contract this build speaks (src/audio.ts) -- taking the vendor
# image would need a second, non-translating code path through a door meant
# to have exactly one. app.py is vendored verbatim from that same directory,
# the same wrapper docker/chatterbox/app.py implements the contract for.
#
# Three stages past the shared torch-venv: deps holds everything the runtime
# runs, bake fetches the weights on top of it, and the image is deps plus the
# baked cache. Native gfx1151 detection, no HSA_OVERRIDE_GFX_VERSION.
#
# The torch-venv stage is the same text in every torch image (kokoro, comfy, the
# chatterbox pair) and reads only the `torch` build context, so BuildKit's cache
# hands each build the same layer and docker stores the venv once. Change all
# copies together, or each image grows its own copy back. The ROCm torch wheel
# bundles MIOpen, rocBLAS and friends, so the dev base adds no second copy.
#
# TORCH_BACKEND picks the lock in engines/torch/ and the index serving it:
# rocm7.2 (default), cu130 for an NVIDIA card, cpu for neither. GPU_TARGETS
# names the gfx architectures whose kernels stay (Strix Halo is gfx1151);
# `all` keeps the wheel whole, about 6.6 GB more.
FROM rocm/dev-ubuntu-24.04:7.2.4@sha256:bdc8e61026cbb844ede93d44d2c50055f51ebb2041906b60182bf3bee3139054 AS torch-venv
# The venv sits on the base's own python3.12 rather than a uv-managed one: uv
# installs its interpreter under /root/.local/share/uv/, and an image that
# leaves that behind boots to `exec /opt/venv/bin/uvicorn: no such file or
# directory`, naming the script rather than the interpreter it cannot reach.
RUN --mount=from=ghcr.io/astral-sh/uv:0.13.13@sha256:b22461f453ec935bce4a4c3f81f6a0b108868936a28d19ba268187a561bb27af,source=/uv,target=/usr/local/bin/uv \
    uv venv --seed --python /usr/bin/python3.12 /opt/venv
ENV PATH="/opt/venv/bin:${PATH}"
ARG TORCH_BACKEND=rocm7.2
ARG GPU_TARGETS=gfx1151
RUN --mount=from=torch,target=/torch \
    pip install --no-cache-dir --require-hashes --no-deps \
      -r /torch/${TORCH_BACKEND}/requirements.txt \
      --extra-index-url https://download.pytorch.org/whl/${TORCH_BACKEND} \
 && python3 /torch/strip_gpu_targets.py /opt/venv/lib/python3.12/site-packages/torch ${GPU_TARGETS}

FROM torch-venv AS deps
ENV PYTHONDONTWRITEBYTECODE=1
ENV PYTHONUNBUFFERED=1
# requirements.txt is hash-locked from requirements.in, torch's own packages
# left to the torch-venv stage. kokoro caps itself below Python 3.13 (every
# release through 0.9.4 and upstream HEAD), which is why this image runs the
# base's 3.12.
RUN --mount=type=bind,source=requirements.txt,target=/tmp/requirements.txt \
    pip install --no-cache-dir --require-hashes --no-deps -r /tmp/requirements.txt
# espeak-ng is a runtime dependency of misaki's G2P (out-of-dictionary
# fallback), not just a build-time one -- a build that only installs it in
# the bake stage produces an image that pronounces common words fine and
# mangles rare ones, silently, with no error anywhere. libsndfile1 backs
# soundfile's WAV encode. rocrand-dev is a runtime dependency too despite the
# "-dev" name: the minimal rocm/dev-ubuntu-24.04 base doesn't ship it, and
# Kokoro's LSTM layer's dropout op needs MIOpen to JIT-compile a HIP kernel
# against <rocrand/rocrand_xorwow.h> the first time it runs -- without this
# package that compile fails with `MIOpen(HIP): Error [Compile] ...
# HIPRTC_ERROR_COMPILATION`, on every single request. Confirmed working with
# it present on this exact box (gfx1151, ROCm 7.2.4).
RUN apt-get update && apt-get install -y --no-install-recommends \
      espeak-ng libsndfile1 rocrand-dev \
    && rm -rf /var/lib/apt/lists/*

# Bakes the HuggingFace download into the image at build time -- matches
# Chatterbox's no-runtime-download posture. Without this, the first real
# request burns the adapter's timeout on a cold download and looks like a
# hung engine.
FROM deps AS bake
ENV HF_HOME=/app/hf_cache
ARG KOKORO_REV=f3ff3571791e39611d31c381e3a41a3af07b4987
RUN python3 -c "\
import huggingface_hub as hh; \
REV='${KOKORO_REV}'; \
_dl, _sd = hh.hf_hub_download, hh.snapshot_download; \
hh.hf_hub_download = lambda *a, **k: _dl(*a, **{**k, 'revision': REV}); \
hh.snapshot_download = lambda *a, **k: _sd(*a, **{**k, 'revision': REV}); \
from kokoro import KPipeline; KPipeline(lang_code='a')"
# Every voice pack as well: KPipeline fetches one the first time it is asked
# for it, and the running container has no network to fetch it over.
RUN python3 -c "\
import huggingface_hub as hh; \
hh.snapshot_download('hexgrad/Kokoro-82M', revision='${KOKORO_REV}', allow_patterns=['voices/*'])"

FROM deps

ENV HF_HOME=/app/hf_cache
# Without this, MIOpen re-searches kernels on every new process -- 5-60s
# added latency per request on this exact ROCm/gfx1151 stack (Kokoro-FastAPI
# on Ryzen AI MAX+ 395 / Radeon 8060S, ROCm 7.2.0).
# https://github.com/remsky/Kokoro-FastAPI/issues/454
ENV MIOPEN_FIND_MODE=2

COPY --from=bake /app/hf_cache /app/hf_cache
# The container runs on a network that reaches nothing (docs/security-model.md), so
# the hub is never asked. Offline, huggingface_hub resolves the `main` that
# from_pretrained asks for through refs/main, which a bake pinned to a commit never
# writes; each cache holds exactly one snapshot, the pinned one. chatterbox keeps
# a second cache nested inside its snapshot for the Cangjie table, hence find.
RUN find /app/hf_cache -type d -name snapshots | while read -r snaps; do \
      mkdir -p "$snaps/../refs" && printf %s "$(ls "$snaps")" > "$snaps/../refs/main"; \
    done
ENV HF_HUB_OFFLINE=1

WORKDIR /app
COPY app.py .

# One spelling of the port: docker.ts derives the container side from EXPOSE
# alone, so a second literal in the command below could drift from it and
# leave the door dialling a port nothing listens on.
ARG PORT=8005
ENV PORT=${PORT}
EXPOSE ${PORT}

# --log-level explicit rather than left to uvicorn's default: the vendor
# kokoro-fastapi image this build replaces hardcoded --log-level debug in
# its entrypoint.sh and flooded the log with a per-request access line;
# warning drops that same class of noise here before it becomes the
# identical problem under a different image.
#
# `exec` so uvicorn, not the shell, is PID 1 and takes the stop signal itself.
# Exec-form CMD would leave $PORT unexpanded.
CMD ["sh", "-c", "exec uvicorn app:app --host 0.0.0.0 --port $PORT --log-level warning"]
