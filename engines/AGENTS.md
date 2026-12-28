# engines

One directory per launched engine; paths below are relative to `engines/`.

`chatterbox-en` and `chatterbox-multi` stay separate images by operator
decision: one image failing to build never blocks the other's launch. They
build from one wrapper, `chatterbox-shared/chatterbox_app.py`, and one
`chatterbox-shared/Dockerfile`; each `app.py` supplies only its own
checkpoint and `generate()` call, each `build-args` only the port to serve, and
each `weights.sha256` the files its checkpoint loads.

`whisper` also runs a wrapper, `whisper/whisper_app.py`, but it is
bind-mounted through `{spec_dir}` rather than baked: it is PID 1, proxies the
OpenAI verb to whisper-server on loopback, and adds the streaming route
whisper-server has no handler for. Editing it needs a container restart, never
an image rebuild.

A build's context is the spec's own directory, so a file two images share is
in neither context. Three files in a spec dir declare what its build needs, all
read generically by `../src/dockerArgs.ts` and appended to the `docker build` a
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

`torch/` is not an engine. It holds one torch lock per backend and the
script that strips kernels for GPUs other than gfx1151, and every torch image
reads it as its `torch` context. Their `torch-venv` stages are the same text,
which is the only reason docker stores the venv once; `../src/enginePins.test.ts`
fails when one drifts.
