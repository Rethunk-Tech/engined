# One recipe, two images: engines/chatterbox-en and engines/chatterbox-multi
# each build this file from their own spec dir as context, passing the
# checkpoint to bake and the port to serve as build args (declared in that
# spec dir's `build-args`, which src/docker.ts turns into `--build-arg`
# flags). They stay separate tags from separate builds by operator decision --
# one image failing to build never blocks the other's launch. This file and
# the model-agnostic half of the wrapper reach each build through the `shared`
# context named in that spec dir's `build-contexts`; app.py comes from the
# spec dir itself.
#
# Verified against the fleet chatterbox image (read-only fleet access, not a
# summary). The wrapper is a FastAPI app speaking the NDJSON /v1/tts contract
# src/audio.ts translates; the upstream devnen repo has no compatible HTTP
# surface of its own. Past the shared torch-venv, deps holds everything the
# runtime runs, bake fetches the weights on top of it, and the image is deps
# plus the baked cache. No build tools enter it: every locked package is a
# wheel, and the two tarballs below are pure Python.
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
# requirements.txt is hash-locked from requirements.in (uv.toml carries the
# target), torch's own packages left to the torch-venv stage.
RUN --mount=from=shared,source=requirements.txt,target=/tmp/requirements.txt \
    pip install --no-cache-dir --require-hashes --no-deps -r /tmp/requirements.txt
# Git VCS URLs cannot carry --hash, so these two land as commit tarballs
# pinned by ADD --checksum; pip then re-checks the same hash via --require-hashes.
# Perth's own deps are hash-locked in requirements.txt.
ADD --checksum=sha256:00e89ff833f7efc1a0ae0ca3c5420ae108b9adbed9c0fb7b03750b854d30f149 \
    https://github.com/resemble-ai/Perth/archive/ff1c8ac55a976971245cdd53c18d6131ca00d993.tar.gz \
    /tmp/perth.tar.gz
RUN printf '%s\n' '/tmp/perth.tar.gz --hash=sha256:00e89ff833f7efc1a0ae0ca3c5420ae108b9adbed9c0fb7b03750b854d30f149' \
      >/tmp/perth.req \
 && pip install --no-cache-dir --no-deps --require-hashes -r /tmp/perth.req
# --no-deps: chatterbox-v2's own pyproject.toml pins numpy>=1.24.0,<1.26.0
# and torch==2.5.1, both older than what this build actually installs above.
# requirements.txt installs the real runtime deps at versions confirmed to
# work here instead of letting pip downgrade to those stale pins.
ADD --checksum=sha256:9454a3833e9eee3527633215b9b417793b93ff5dfc1fe3b7ccfbcb09c9c6a6ee \
    https://github.com/devnen/chatterbox-v2/archive/cc0357396d9c73fc1e6c544ee40bb596020edd09.tar.gz \
    /tmp/chatterbox.tar.gz
RUN printf '%s\n' '/tmp/chatterbox.tar.gz --hash=sha256:9454a3833e9eee3527633215b9b417793b93ff5dfc1fe3b7ccfbcb09c9c6a6ee' \
      >/tmp/chatterbox.req \
 && pip install --no-cache-dir --no-deps --require-hashes -r /tmp/chatterbox.req

# gfx1151 dtype fixes for torch 2.9+ (numpy float64 leaking into float32-only
# ops) -- same two patches devnen/Chatterbox-TTS-Server carries for this
# hardware/torch pairing. Path is a glob on the venv's real install tree, not
# a literal python3.12 -- that hardcodes the interpreter minor version the
# venv happens to carry today, and a future bump silently stops matching:
# the sed exits 0, patches nothing, the image builds clean, and inference
# fails on gfx1151, the silent-failure class this project exists to catch.
RUN sed -i \
    's/wav = torch\.from_numpy(wav)$/wav = torch.from_numpy(wav).float()/' \
    /opt/venv/lib/python3.*/site-packages/chatterbox/models/s3tokenizer/s3tokenizer.py && \
    sed -i \
    's/mel_spec = self\._mel_filters\.to(self\.device) @ magnitudes/mel_spec = self._mel_filters.to(self.device).to(magnitudes.dtype) @ magnitudes/' \
    /opt/venv/lib/python3.*/site-packages/chatterbox/models/s3tokenizer/s3tokenizer.py
RUN sed -i \
    's/utt_embeds = self\.inference(mels\.to(self\.device),/utt_embeds = self.inference(mels.to(self.device).float(),/' \
    /opt/venv/lib/python3.*/site-packages/chatterbox/models/voice_encoder/voice_encoder.py

RUN apt-get update && apt-get install -y --no-install-recommends \
      libsndfile1 ffmpeg \
    && rm -rf /var/lib/apt/lists/*

FROM deps AS bake
# Bakes the model weights into this layer under HF_HOME so the running
# container needs no download, no volume and no [[artifact]] -- same
# no-runtime-download posture docker/README.md documents for this image, and
# the same technique kokoro's own Dockerfile.rocm uses. The two args below
# must name the same class app.py imports, or the cache populated here misses
# at runtime; they are declared here rather than at the top of the stage so
# every layer above stays shared between the two images' builds.
#
# `docker build` attaches no /dev/kfd or /dev/dri, so ROCm torch reports no
# device here even though a checkpoint's tensors are saved as CUDA-located
# storages -- device='cpu' below only tells from_pretrained where to put the
# model AFTER load, and the failure is inside torch.load's deserialization,
# before that argument applies. The torch.load monkeypatch forces every
# load in this process to map_location=cpu regardless of what the checkpoint
# claims, without touching what from_pretrained actually requests -- so the
# same files land in the cache a real run would fetch, which is the one
# thing this step exists to guarantee.
ARG CHECKPOINT_MODULE
ARG CHECKPOINT_CLASS
# Each checkpoint is its own Hugging Face repo with its own history, so the
# pinned revision is per image, not shared.
ARG CHECKPOINT_REV
ENV HF_HOME=/app/hf_cache
RUN python3 -c "\
import huggingface_hub as hh, importlib, torch; \
REV='${CHECKPOINT_REV}'; \
_dl, _sd = hh.hf_hub_download, hh.snapshot_download; \
hh.hf_hub_download = lambda *a, **k: _dl(*a, **{**k, 'revision': REV}); \
hh.snapshot_download = lambda *a, **k: _sd(*a, **{**k, 'revision': REV}); \
_load = torch.load; \
torch.load = lambda *a, **k: _load(*a, **{**k, 'map_location': 'cpu'}); \
getattr(importlib.import_module('${CHECKPOINT_MODULE}'), '${CHECKPOINT_CLASS}') \
    .from_pretrained(device='cpu')"
# The forced aligner chatterbox_app.py places words with, baked beside the voice under
# the same cache so the runtime downloads nothing.
ENV TORCH_HOME=/app/hf_cache/torch
# torchaudio fetches these weights from dl.fbaipublicfiles.com with no hash check; this copy is
# byte-identical to that file and pinned by sha256, so get_model() below only loads the cache.
ADD --checksum=sha256:20ef12963ab4924bef49ac4fc7f58ad5da2ee43b2c11bc8c853c9b90ecdbc680 \
    https://huggingface.co/selectorrrr/ctc_alignment_mling_uroman/resolve/c13912af40f24d0f910181f141d6f917caf6edcc/model.pt \
    /app/hf_cache/torch/hub/checkpoints/model.pt
RUN python3 -c "from torchaudio.pipelines import MMS_FA; MMS_FA.get_model()"
# chatterbox-multi's tokenizer builds a pkuseg segmenter at load, which downloads
# its model from GitHub into PKUSEG_HOME unless it is already there.
ENV PKUSEG_HOME=/app/hf_cache/pkuseg
RUN python3 -c "from spacy_pkuseg import pkuseg; pkuseg()"

FROM deps

ENV HF_HOME=/app/hf_cache
ENV TORCH_HOME=/app/hf_cache/torch
# MIOpen's default kernel search picks a GemmFwdRest fallback for the vocoder's
# convolutions and warns that it was handed no workspace. FAST skips that
# search and cuts RTF sharply; NORMAL, HYBRID and DYNAMIC_HYBRID all
# behave like the default from the default, so this one mode is the whole
# win -- and vocoding dominates wall time, making it the single largest lever
# on either engine. Figures: docs/engines.md.
ENV MIOPEN_FIND_MODE=FAST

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
ENV PKUSEG_HOME=/app/hf_cache/pkuseg

WORKDIR /app
COPY --from=shared chatterbox_app.py .
COPY app.py .

ARG PORT
ENV PORT=${PORT}
EXPOSE ${PORT}
# `exec` so uvicorn, not the shell, is PID 1 and takes the stop signal itself.
# Exec-form CMD would leave $PORT unexpanded, and the port is a build arg.
CMD ["sh", "-c", "exec uvicorn app:app --host 0.0.0.0 --port $PORT"]
