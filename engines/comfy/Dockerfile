# Verified against the fleet ComfyUI image (read-only fleet access, not a
# summary). ComfyUI needs only the shared torch venv, its own wheels on top,
# and the checkout; every package in its lock is a wheel, so no build tools
# enter the image. Native gfx1151 detection, no HSA_OVERRIDE_GFX_VERSION.
#
# The torch-venv stage is the same text in every torch image (kokoro, comfy, the
# chatterbox pair) and reads only the `torch` build context, so BuildKit's cache
# hands each build the same layer and docker stores the venv once. Change all
# copies together, or each image grows its own copy back.
#
# TORCH_BACKEND picks the lock in engines/torch/ and the index serving it:
# rocm7.2 (default), cu130 for an NVIDIA card, cpu for neither. GPU_TARGETS
# names the gfx architectures whose kernels stay (Strix Halo is gfx1151);
# `all` keeps the wheel whole, about 6.6 GB more.
#
# The base is plain Ubuntu: the ROCm torch wheel bundles HIP, MIOpen, rocBLAS
# and the rest, and needs only libatomic from the system. MIOpen compiles some
# kernels at first use against ROCm's headers, rocRAND's among them (kokoro's
# LSTM dropout), so those headers come across from the ROCm image, 11 MB of it.
FROM rocm/dev-ubuntu-24.04:7.2.4@sha256:bdc8e61026cbb844ede93d44d2c50055f51ebb2041906b60182bf3bee3139054 AS rocm-headers
RUN apt-get update && cd /tmp && apt-get download rocrand-dev && dpkg-deb -x rocrand-dev_*.deb /

FROM ubuntu:24.04@sha256:168a88cc61bdd95c8f871e3903d4e0a525e340c2b28a70dadd6d1503ecc7c391 AS torch-venv
RUN apt-get update && apt-get install -y --no-install-recommends python3.12 libatomic1 \
    && rm -rf /var/lib/apt/lists/*
COPY --from=rocm-headers /opt/rocm-7.2.4/include /opt/rocm/include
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

FROM torch-venv
# requirements.txt is hash-locked from requirements.in: ComfyUI's own deps,
# torch's packages left to the torch-venv stage.
RUN --mount=type=bind,source=requirements.txt,target=/tmp/requirements.txt \
    pip install --no-cache-dir --require-hashes --no-deps -r /tmp/requirements.txt

# BuildKit fetches the commit itself, so the image carries no git and no
# .git; ComfyUI reads neither at runtime.
ARG COMFYUI_COMMIT=7a28332047b6af638dc6c7f72ef3481a718769fd
ADD https://github.com/comfyanonymous/ComfyUI.git#${COMFYUI_COMMIT} /opt/comfyui
WORKDIR /opt/comfyui

# One spelling of the port: docker.ts derives the container side from EXPOSE
# alone, so a second literal in the entrypoint below could drift from it and
# leave the door dialling a port nothing listens on.
ARG PORT=8188
ENV PORT=${PORT}
EXPOSE ${PORT}

# --preview-method latent2rgb is not baked in here: it is spec.toml's
# `command`, appended to this ENTRYPOINT by docker.ts's buildRunArgs. Its
# absence is silent -- the relay never receives a binary preview frame
# without it -- which is why it lives in the spec, not this image or an
# operator's config.
#
# A shell is needed to expand $PORT, and a `sh -c` entrypoint receives that
# appended command as positional parameters rather than on the command line:
# `"$@"` puts them back, and the `--` fills $0 so the first one is not eaten.
# `exec` keeps python3 as PID 1, which is what spec.toml's `init = true`
# exists to hand a SIGTERM to.
ENTRYPOINT ["sh", "-c", "exec python3 main.py --listen 0.0.0.0 --port $PORT \"$@\"", "--"]
