/** The Comfy engine's spec assembly: it has no router mode or presets INI, so the one gap `loadSpec` cannot close is the models mount, a host bind at its `models_dir` as `buildLlamaSpec` does for llama. A named volume would start Comfy on an empty store. */

import { ParseError } from './errors/parse.ts'
import { applyEngineArgs } from './spec.ts'
import { type ContainerSpec, isContainerSpec, type LoadedSpec } from './specTypes.ts'
import type { EngineEntry } from './types.ts'

const MODELS_CONTAINER_PATH = '/opt/comfyui/models'
/** ComfyUI's own temp directory: `{WORKDIR}/temp` with WORKDIR `/opt/comfyui`. */
export const COMFY_TEMP_DIR = '/opt/comfyui/temp'

/** A name that cannot walk out of comfy's temp directory when joined onto it. */
export function safeComfyTempName(name: string): boolean {
  return name !== '' && !name.includes('/') && !name.includes('\\') && !name.includes('..')
}

/** Mounted read-write, not `:ro`: ComfyUI writes caches beneath its models directory. Tightening it needs evidence it still starts clean. */
export function buildComfySpec(engine: EngineEntry, loaded: LoadedSpec): ContainerSpec {
  if (!isContainerSpec(loaded.spec)) {
    throw new ParseError(
      `engine "${engine.id}": comfy spec must be a container spec`,
      loaded.source,
    )
  }
  if (engine.models_dir === undefined) {
    throw new ParseError(`engine "${engine.id}": comfy engine has no models_dir`, loaded.source)
  }
  const { spec } = loaded
  spec.volumes = [...spec.volumes, { name: engine.models_dir, path: MODELS_CONTAINER_PATH }]
  spec.tmpfs = [...(spec.tmpfs ?? []), COMFY_TEMP_DIR]
  return applyEngineArgs(engine, spec)
}
