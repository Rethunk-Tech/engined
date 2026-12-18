# Thin wrapper, not a rebuild: it only adds the EXPOSE docker.ts's port discovery
# needs. The upstream image declares none, so engined's checkImage() refuses to
# `docker run` it. 8080 is whisper-server's own default, matching the command's
# `--host 0.0.0.0` with no `--port` override.
#
# main-vulkan, not main: upstream builds it with GGML_VULKAN and ships
# mesa-vulkan-drivers, so RADV comes bundled rather than depending on the host's
# userspace driver, and no from-source build is needed. Check the startup log for
# "ggml_vulkan: Found ... Vulkan devices" and "using Vulkan0 backend" to tell real
# offload from a driver that loaded and silently fell back to CPU. The CLI
# surface matches the CPU image, so the command's flags are unchanged.
FROM ghcr.io/ggml-org/whisper.cpp:main-vulkan@sha256:8b098f3156cbd5ed0c491cfb8a93d13001ac15f836e6d8157fbd3e7096a032e8
# ENV as well as EXPOSE, because the two readers of this port arrive by
# different routes: docker.ts reads EXPOSE off the built image, while
# whisper_app.py is bind-mounted through {spec_dir} and never rebuilt, so a
# baked-in literal there could drift from this one on nothing more than a
# container restart. The environment is the only channel that reaches both.
ARG PORT=8080
ENV PORT=${PORT}
EXPOSE ${PORT}
# whisper_app.py (stdlib only) is the container's PID 1 via quiet.sh, and the
# upstream runtime layer ships no interpreter.
RUN apt update \
  && apt install --no-install-recommends -y python3 \
  && rm -rf /var/lib/apt/lists/* /var/cache/apt/archives/*
