/** Proposing a first config.toml from what the host can run and what is shipped. */

import type { ShippedEngine } from '../../configsvcShipped.ts'
import type { EditOp } from '../../editOps.ts'
import type { DoctorCheck, ModelFile } from './data.ts'

export type { DoctorCheck }

export type Candidate = ShippedEngine & { files: ModelFile[] }

const FILE_EXT_RE = /\.[^.]+$/
const NON_ID_RE = /[^A-Za-z0-9._-]+/g
const TRIM_DOT_RE = /^[-.]+|[-.]+$/g

const FIRST_RUN_LINE_RE =
  /^(\[configsvc\]|enable = true|\[\[engine\]\]|id = "[^"]*"|agent_version = "[^"]*")$/

/** The config first start writes (src/firstRun.ts), still as written: nothing in it was chosen by hand, so the Starter may replace it. */
export function untouchedFirstRun(text: string): boolean {
  if (!text.startsWith('# Written on first start from the agent CLIs')) {
    return false
  }
  const lines = text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('#'))
  // First start writes every engine with its version, so an id-only engine was added by hand.
  const count = (prefix: string): number => lines.filter((l) => l.startsWith(prefix)).length
  return (
    lines.every((line) => FIRST_RUN_LINE_RE.test(line)) &&
    count('[[engine]]') === count('agent_version = ')
  )
}

/** Engines that run on this computer first; agent CLIs, which send prompts to a vendor's cloud, last. */
export function localFirst<T extends { kind: string }>(engines: readonly T[]): T[] {
  return [...engines].sort(
    (a, b) => Number(a.kind === 'agentic-cli') - Number(b.kind === 'agentic-cli'),
  )
}

/** The failed doctor checks that would stop this engine from running, including those the current config does not need. */
export function blockers(engine: ShippedEngine, checks: readonly DoctorCheck[]): DoctorCheck[] {
  const needed = new Set<string>(engine.devices)
  if (engine.kind !== 'agentic-cli') {
    needed.add('docker')
  }
  if (engine.agent !== undefined) {
    needed.add(`agent ${engine.agent}`)
  }
  if (engine.agent !== undefined) {
    // Every agent CLI runs inside the bwrap sandbox with its own pasta network namespace.
    needed.add('bwrap')
    needed.add('pasta')
  }
  return checks.filter((c) => (!c.ok || c.wouldFail === true) && needed.has(c.id))
}

/** Engines worth proposing: those with nothing blocking them. */
export function proposedByDefault(engine: ShippedEngine, blocked: readonly DoctorCheck[]): boolean {
  if (blocked.length > 0) {
    return false
  }
  // An agent CLI is proposed only once it was found on this account: without a version, dispatch refuses it.
  return engine.kind === 'agentic-cli'
    ? engine.agent_version !== undefined
    : ['openai-http', 'stt'].includes(engine.kind)
}

/** A model id (no slash, no INI breakers) from a weights file name. */
export function modelIdFromFile(path: string): string {
  const base = path.split('/').pop() ?? path
  return base.replace(FILE_EXT_RE, '').replace(NON_ID_RE, '-').replace(TRIM_DOT_RE, '')
}

/** An engine that serves nothing until a route names a weights file under its models_dir. */
export function needsWeights(engine: ShippedEngine): boolean {
  return engine.models_dir !== undefined && (engine.kind === 'openai-http' || engine.kind === 'stt')
}

export interface Pick {
  engine: Candidate
  /** Weights to route to: a role for a llama file, none for the single-role kinds. */
  files: { path: string; role?: string }[]
}

export const LOCAL_UPSTREAM_OP: EditOp = {
  op: 'addEntry',
  table: 'upstream',
  entry: { id: 'local', egress: 'none' },
}

/** A shipped engine's `[[engine]]` entry and, for the kinds that need no weights file and were given none, its one route. */
export function engineOps(engine: ShippedEngine, roles = 1, files = 0): EditOp[] {
  const ops: EditOp[] = [
    {
      op: 'addEntry',
      table: 'engine',
      entry: engineEntry(engine, roles),
    },
  ]
  if (engine.kind === 'agentic-cli') {
    ops.push({ op: 'addEntry', table: 'route', entry: { engine: engine.id } })
  } else if ((engine.kind === 'tts' || engine.kind === 'comfy') && files === 0) {
    // A route naming a file serves the engine; a bare one beside it makes the config refuse to load.
    ops.push({ op: 'addEntry', table: 'route', entry: { engine: engine.id, upstream: 'local' } })
  }
  return ops
}

/** Keeps the config UI starting once the proposal replaces the config that turned it on. */
const CONFIGSVC_ON_OP: EditOp = { op: 'setKey', path: ['configsvc', 'enable'], value: true }

/** An agent CLI not found on this account: dispatch refuses an engine with no agent_version. */
export const agentMissing = (engine: ShippedEngine): boolean =>
  engine.kind === 'agentic-cli' && engine.agent_version === undefined

/** Edits that turn an empty config into the proposal: the config UI kept on, the local upstream, the chosen engines and their routes. */
export function starterOps(picks: readonly Pick[], windowsSandbox = false): EditOp[] {
  const ops: EditOp[] = [CONFIGSVC_ON_OP, LOCAL_UPSTREAM_OP]
  if (
    windowsSandbox &&
    picks.some((p) => p.engine.kind === 'agentic-cli' && !agentMissing(p.engine))
  ) {
    ops.push({ op: 'setKey', path: ['windows_sandbox'], value: 'appcontainer' })
  }
  for (const { engine, files } of picks) {
    if ((needsWeights(engine) && files.length === 0) || agentMissing(engine)) {
      continue
    }
    const roles = new Set(files.map((f) => f.role ?? 'chat')).size
    ops.push(...engineOps(engine, roles, files.length))
    for (const file of files) {
      ops.push({
        op: 'addEntry',
        table: 'route',
        entry: {
          engine: engine.id,
          upstream: 'local',
          model: modelIdFromFile(file.path),
          filename: file.path,
          ...(file.role === undefined ? {} : { role: file.role }),
        },
      })
    }
  }
  return ops
}

function engineEntry(engine: ShippedEngine, roles: number): Record<string, unknown> {
  if (engine.models_dir === undefined) {
    return engine.agent_version === undefined
      ? { id: engine.id }
      : { id: engine.id, agent_version: engine.agent_version }
  }
  if (engine.kind === 'openai-http') {
    // The llama spec takes --models-max from config and has no default of its own.
    return { id: engine.id, models_dir: engine.models_dir, models_max: Math.max(1, roles) }
  }
  return { id: engine.id, models_dir: engine.models_dir }
}
