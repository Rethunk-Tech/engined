/** Which submitted prompt belongs to which caller, kept across restarts so a caller can still fetch its output. Aged out and capped; `POST /history` erases an entry. */

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import process from 'node:process'
/** NUL, so the composed key stays unambiguous and `startsWith` can scope a scan to one (engine, origin) pair: no engine id, origin or `prompt_id` can contain one. */
import type { ComfyBinding, ComfyBindings, DoorContext } from './doorContext.ts'
import { stateDir, writeFileAtomic } from './paths.ts'
import { writeToStdout } from './provenance.ts'
import { errMessage, isRecord, MS_PER_DAY, parseRecord } from './records.ts'
export const COMFY_KEY_SEP = '\u0000'

export function comfyKey(engineId: string, origin: string, promptId: string): string {
  return `${engineId}${COMFY_KEY_SEP}${origin}${COMFY_KEY_SEP}${promptId}`
}

/** The binding table on disk: ids, filenames and the `/view` triple, never a request body (a `prompt_id` is comfy's job handle). Persisted so a restart does not refuse a stored output to its creator. */
export function comfyBindingsPath(): string {
  return join(stateDir(), 'comfy-bindings.json')
}

/** Dropping what this build cannot read is safe, but silently it makes a state-format change look like an idle week. The logged line is a count, never a key (a key carries the prompt id). */
function viewsOf(raw: unknown[]): { filename: string; subfolder: string; type: string }[] {
  const views: { filename: string; subfolder: string; type: string }[] = []
  for (const item of raw) {
    if (!isRecord(item) || typeof item.filename !== 'string') {
      continue
    }
    views.push({
      filename: item.filename,
      subfolder: typeof item.subfolder === 'string' ? item.subfolder : '',
      type: typeof item.type === 'string' ? item.type : '',
    })
  }
  return views
}

export function loadComfyBindings(write: (line: string) => void = writeToStdout): ComfyBindings {
  let text = ''
  try {
    text = readFileSync(comfyBindingsPath(), 'utf8')
  } catch {
    // No table yet. An empty one refuses every stored output, which is the
    // safe direction to fail, and so is a file this build cannot read.
  }
  const raw = parseRecord(text)
  if (raw === null) {
    // An absent table is the ordinary first start; one that will not parse is
    // a table voided whole, which is worth telling apart from it.
    if (text !== '') {
      write(JSON.stringify({ comfy_bindings: 'unreadable', dropped: 'all', kept: 0 }))
    }
    return new Map()
  }
  // Age is not filtered here: every read goes through `liveBinding`, so one mechanism decides what is servable.
  let dropped = 0
  const table = new Map(
    Object.entries(raw).flatMap(([key, value]): [string, ComfyBinding][] => {
      // Anything not of this shape is dropped rather than repaired: an entry
      // this build cannot read is an entry it cannot vouch for, and an empty
      // table refuses stored outputs, which is the safe direction to fail.
      if (!isRecord(value) || typeof value.at !== 'number' || !Array.isArray(value.views)) {
        dropped += 1
        return []
      }
      return [[key, { at: value.at, views: viewsOf(value.views) }]]
    }),
  )
  if (dropped > 0) {
    write(JSON.stringify({ comfy_bindings: 'partial', dropped, kept: table.size }))
  }
  return table
}

/**
 * How long a binding is served. The count bound limits the table, not time, so a consumer
 * cannot plan around it; age lets `GET /view` be described (fetch within a week). Long
 * enough for generate-today-fetch-tomorrow, short enough not to accumulate forever.
 */
const COMFY_BINDING_TTL_DAYS = 7
const COMFY_BINDING_TTL_MS = COMFY_BINDING_TTL_DAYS * MS_PER_DAY

/** Whether a binding bound at `at` has aged out. */
export function expired(at: number, now: number): boolean {
  return now - at >= COMFY_BINDING_TTL_MS
}

/** The binding for this key if still servable. Checked on read, not only at save: eviction happens on write, so otherwise expiry would depend on unrelated traffic. */
export function liveBinding(ctx: DoorContext, key: string): ComfyBinding | undefined {
  const bound = ctx.comfyBindings.get(key)
  return bound !== undefined && !expired(bound.at, Date.now()) ? bound : undefined
}

/**
 * How many bindings the table keeps. Count, not age: a `prompt_id` has no timestamp and
 * `Map` order already puts the oldest first. Eviction makes `GET /view` refuse an output
 * the door produced, so this sits well above a session's plausible output. Revisit before
 * raising it: the whole-table rewrite on every save, and `comfyViewBound`'s linear scan.
 */
const COMFY_BINDINGS_MAX = 1000

// The whole table is rewritten on every bind: bounded by COMFY_BINDINGS_MAX, so an append
// log only earns its complexity if that cap is raised far enough for the rewrite to be felt.
/**
 * Eviction lands only once the write has: on a full disk or unwritable state dir a failed
 * write evicts nothing, so the table stays a superset of the file (refusing nothing). The
 * failure reports itself and the call still answers; only unwritten bindings are lost at restart.
 */
export function saveComfyBindings(bindings: ComfyBindings): void {
  // Two bounds, age first and then count. A binding is inserted when its
  // prompt is queued and only mutated in place afterwards, so insertion order
  // is creation order and the oldest survivors are the ones the count drops.
  const now = Date.now()
  const live: [string, ComfyBinding][] = []
  const evicted: string[] = []
  for (const [key, bound] of bindings) {
    if (expired(bound.at, now)) {
      evicted.push(key)
    } else {
      live.push([key, bound])
    }
  }
  const overCount = Math.max(0, live.length - COMFY_BINDINGS_MAX)
  const kept = live.slice(overCount)
  evicted.push(...live.slice(0, overCount).map(([key]) => key))
  const file = comfyBindingsPath()
  try {
    writeFileAtomic(file, JSON.stringify(Object.fromEntries(kept)))
  } catch (err) {
    process.stderr.write(`comfy bindings not persisted: ${errMessage(err)}\n`)
    return
  }
  for (const key of evicted) {
    bindings.delete(key)
  }
}
