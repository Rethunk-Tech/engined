# llama.cpp server, Vulkan/RADV, gfx1151 (Strix Halo).
#
# The source is PrismML-Eng/llama.cpp (a fork of upstream, MIT) at the exact
# LLAMA_COMMIT below; the built image labels that commit so a measurement can be
# tied to its source. The fork rather than mainline for faster decode (figures:
# docs/tuning.md).
#
# Fedora, not rocm/dev-ubuntu like the sibling engines -- this is a Vulkan
# build (mesa-vulkan-drivers + the loader), not a ROCm/PyTorch one, so it
# doesn't need and doesn't take the ROCm base. See spec.toml: this engine
# takes only /dev/dri and deliberately not /dev/kfd, which is the same split
# reflected in the base image choice here.

# Global, so the final stage can label the same values without repeating them.
ARG REPO=https://github.com/PrismML-Eng/llama.cpp.git
# A branch name here would let two builds of the same tree produce different
# llama.cpp with nothing recording which one.
ARG LLAMA_COMMIT=cefef7c9d1415814ef2d00ca721ee1b8a6984d55

FROM quay.io/fedora/fedora:46@sha256:9da8589fd494ebcba4c2d283dedb6cdaa5108dea9c81e19085e050d31a94cf01 AS builder

RUN dnf -y --nodocs --setopt=install_weak_deps=False install \
  git \
  make gcc gcc-c++ cmake ninja-build lld clang clang-devel compiler-rt libcurl-devel rdma-core-devel \
  vulkan-loader-devel vulkaninfo mesa-vulkan-drivers \
  spirv-headers-devel glslc patch \
  && dnf clean all && rm -rf /var/cache/dnf/*

WORKDIR /opt/llama.cpp
ARG REPO
ARG LLAMA_COMMIT
RUN git clone "${REPO}" . \
    && git checkout --detach "${LLAMA_COMMIT}" \
    && git submodule update --init --recursive

# MAX_REPETITION_THRESHOLD 2000 -> 100000: too low for complex tool-call
# grammars (json-schema-derived GBNF can legitimately need more repetitions).
# The grep fails the build if a new commit moved or renamed the define.
RUN sed -i 's/^#define MAX_REPETITION_THRESHOLD 2000$/#define MAX_REPETITION_THRESHOLD 100000/' src/llama-grammar.cpp \
    && grep -qx '#define MAX_REPETITION_THRESHOLD 100000' src/llama-grammar.cpp

# The Hadamard rotation as one 2D matmul, as before the fork's 4D reshape for
# multi-GPU tensor split (71c14732): Vulkan runs the 4D form off its fast path,
# and ornith decodes slower. The output is identical; -sm tensor is never
# used here. The grep fails the build if a new commit changed the helper.
RUN sed -i \
      -e 's|res = ggml_cont_4d(ctx, cur, n, cur->ne\[0\]/n, cur->ne\[1\], cur->ne\[2\]\*cur->ne\[3\]);|res = ggml_cont_2d(ctx, cur, n, ggml_nelements(cur)/n);|' \
      -e 's|res = ggml_reshape_4d(ctx, cur, n, cur->ne\[0\]/n, cur->ne\[1\], cur->ne\[2\]\*cur->ne\[3\]);|res = ggml_reshape_2d(ctx, cur, n, ggml_nelements(cur)/n);|' \
      src/llama-impl.h \
    && [ "$(grep -c '_2d(ctx, cur, n, ggml_nelements(cur)/n);' src/llama-impl.h)" = 2 ]

# EXAMPLES=OFF breaks the build: LLAMA_BUILD_SERVER depends on it in this fork's
# CMakeLists.
#
# Vulkan alone. A ROCm backend beside it decodes slower, and every route here
# decodes more than it prefills (figures: docs/tuning.md). Building both would
# also force each route to pin `device`, since one naming none gets whichever
# backend ggml ranks first.
#
# No embedded web UI: engined serves the API only, and the prebuilt UI bucket
# drops old build numbers, which fails the build of any pin once its assets go.
RUN cmake -S . -B build -G Ninja \
    -DGGML_VULKAN=ON \
    -DCMAKE_BUILD_TYPE=Release \
    -DGGML_RPC=ON \
    -DCMAKE_INSTALL_PREFIX=/usr \
    -DLLAMA_BUILD_TESTS=OFF \
    -DLLAMA_BUILD_EXAMPLES=ON \
    -DLLAMA_BUILD_SERVER=ON \
    -DLLAMA_BUILD_UI=OFF \
    -DLLAMA_USE_PREBUILT_UI=OFF \
    && cmake --build build --config Release \
    && cmake --install build --config Release

RUN find /opt/llama.cpp/build -type f -name 'lib*.so*' -exec cp {} /usr/lib64/ \; && ldconfig

FROM quay.io/fedora/fedora-minimal:46@sha256:6b2c8a523a89479543d6216db02ed1329fb37265c6107b903ccc94e82c45aab9
ARG REPO
ARG LLAMA_COMMIT
LABEL org.opencontainers.image.source="${REPO}" \
      org.opencontainers.image.revision="${LLAMA_COMMIT}"

RUN microdnf -y --nodocs --setopt=install_weak_deps=0 install \
  bash ca-certificates libatomic libstdc++ libgcc libgomp libibverbs \
  vulkan-loader mesa-vulkan-drivers \
  && microdnf clean all && rm -rf /var/cache/dnf/*

COPY --from=builder /usr/bin/llama-server /usr/bin/llama-server
COPY --from=builder /usr/lib64/libllama.so* /usr/lib64/libllama-common.so* /usr/lib64/libllama-server-impl.so \
  /usr/lib64/libggml*.so* /usr/lib64/libmtmd*.so* /usr/lib64/
RUN ldconfig

# The fork's default port moved off 8080; engined reads the port from EXPOSE, so the image pins both.
ENV LLAMA_ARG_PORT=8080
EXPOSE 8080
ENTRYPOINT ["/usr/bin/llama-server"]
