/**
 * Structured edits to `config.toml` text that keep every comment and the
 * layout around what changed. Each edit parses with toml-patch, mutates the
 * object, and patches the text back; then Bun's own parser must read the
 * result as exactly the mutated object, or the edit throws. A wrong file is
 * never returned.
 */
import { parse, patch, stringify } from '@decimalturn/toml-patch'
import { ID_RE } from './config.ts'
import type { EditOp, TomlPath } from './editOps.ts'
import { dropRanges, tableBlocks } from './localConfigPrune.ts'
import { isRecord } from './records.ts'
import { qualifiedSegments } from './routeAddress.ts'

export type { EditOp, TomlPath }

type Doc = Record<string, unknown>

/** Edits run on LF text; toml-patch would otherwise pick the platform's line ending for lines it writes. */
const LF_FORMAT = { newLine: '\n' }

const COMMENT_LINE = /^\s*#/
const BLANK_OR_COMMENT = /^\s*(#.*)?$/

/** Tables whose entries carry an `id` other entries can point at. */
const ID_TABLES = ['engine', 'upstream', 'model', 'chain'] as const

function entriesOf(doc: Doc, table: string): Doc[] {
  const entries = doc[table]
  return Array.isArray(entries) ? entries.filter(isRecord) : []
}

function applyOne(doc: Doc, op: EditOp): void {
  switch (op.op) {
    case 'setKey':
      setAt(doc, op.path, op.value)
      return
    case 'addEntry': {
      const entries = doc[op.table] ?? []
      if (!Array.isArray(entries)) {
        throw new Error(`"${op.table}" is not an array of tables`)
      }
      entries.push(structuredClone(op.entry))
      doc[op.table] = entries
      return
    }
    case 'removeEntry': {
      const entries = doc[op.table]
      if (!Array.isArray(entries) || entries[op.index] === undefined) {
        throw new Error(`${op.table}[${op.index}] does not exist`)
      }
      entries.splice(op.index, 1)
      if (entries.length === 0) {
        delete doc[op.table]
      }
      return
    }
    case 'renameId':
      renameId(doc, op.table, op.oldId, op.newId)
      return
    default: {
      const _never: never = op
      throw new Error(`unhandled edit op: ${JSON.stringify(_never)}`)
    }
  }
}

/** One step down a path; a missing table key is created (an `args` table), a missing array slot is not. */
function descend(node: unknown, step: string | number): object | undefined {
  let next: unknown
  if (Array.isArray(node) && typeof step === 'number') {
    next = node[step]
  } else if (isRecord(node) && typeof step === 'string') {
    refuseInherited(step)
    next = Object.hasOwn(node, step) ? node[step] : undefined
    if (next === undefined) {
      next = {}
      node[step] = next
    }
  }
  return typeof next === 'object' && next !== null ? next : undefined
}

function refuseInherited(key: string): void {
  if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
    throw new Error(`"${key}" is not a config key`)
  }
}

function setAt(doc: Doc, path: TomlPath, value: unknown): void {
  const last = path.at(-1)
  if (last === undefined) {
    throw new Error('empty path')
  }
  let node: unknown = doc
  for (const step of path.slice(0, -1)) {
    node = descend(node, step)
    if (node === undefined) {
      throw new Error(`nothing at ${path.join('.')}`)
    }
  }
  if (Array.isArray(node) && typeof last === 'number') {
    node[last] = structuredClone(value)
    return
  }
  if (!isRecord(node) || typeof last !== 'string') {
    throw new Error(`${path.join('.')} does not address a key`)
  }
  refuseInherited(last)
  if (value === undefined) {
    delete node[last]
  } else {
    node[last] = structuredClone(value)
  }
}

/** toml-patch cannot create a missing `[[table]]` key and misplaces an appended entry among comments, so every new entry is appended as text. */
function appendEntry(src: string, table: string, entry: Record<string, unknown>): string {
  const block = stringify({ [table]: [entry] }, LF_FORMAT)
  return src.trim() === '' ? block : `${src.trimEnd()}\n\n${block}`
}

/** toml-patch leaves comments that sat immediately above a removed `[[table]]`; drop them with the entry. A comment above a blank line stays. */
function dropCommentedEntry(src: string, table: string, index: number): string {
  const lines = src.split('\n')
  const range = tableBlocks(lines, table)[index]
  if (range === undefined) {
    throw new Error(`${table}[${index}] does not exist`)
  }
  const [from, to] = range
  let start = from
  while (start > 0 && COMMENT_LINE.test(lines[start - 1] as string)) {
    start -= 1
  }
  if (start === from) {
    const patched = parse(src) as Doc
    applyOne(patched, { op: 'removeEntry', table, index })
    return patch(src, patched, LF_FORMAT)
  }
  let end = to
  while (end > from + 1 && BLANK_OR_COMMENT.test(lines[end - 1] as string)) {
    end -= 1
  }
  let stop = end
  while (stop < lines.length - 1 && (lines[stop] as string).trim() === '') {
    stop += 1
  }
  return dropRanges(lines, [[start, stop]])
}

/** Runs `ops` in order against `src`; any op, or a result Bun reads differently, throws. */
export function applyOps(source: string, ops: readonly EditOp[]): string {
  const crlf = source.includes('\r\n')
  const src = crlf ? source.replaceAll('\r\n', '\n') : source
  const out = applyLf(src, ops)
  return crlf ? out.replaceAll('\n', '\r\n') : out
}

function applyLf(src: string, ops: readonly EditOp[]): string {
  let text = src
  const expected = Bun.TOML.parse(src) as Doc
  for (const op of ops) {
    applyOne(expected, op)
    if (op.op === 'addEntry') {
      text = appendEntry(text, op.table, op.entry)
    } else if (op.op === 'removeEntry') {
      text = dropCommentedEntry(text, op.table, op.index)
    } else {
      const patched = parse(text) as Doc
      applyOne(patched, op)
      text = patch(text, patched, LF_FORMAT)
    }
    if (!Bun.deepEquals(Bun.TOML.parse(text), expected, true)) {
      throw new Error('the edit would not round-trip; nothing was changed')
    }
  }
  return text
}

export const setKey = (src: string, path: TomlPath, value: unknown): string =>
  applyOps(src, [{ op: 'setKey', path, value }])
export const addEntry = (src: string, table: string, entry: Record<string, unknown>): string =>
  applyOps(src, [{ op: 'addEntry', table, entry }])
export const removeEntry = (src: string, table: string, index: number): string =>
  applyOps(src, [{ op: 'removeEntry', table, index }])
export const renameIdIn = (src: string, table: string, oldId: string, newId: string): string =>
  applyOps(src, [{ op: 'renameId', table, oldId, newId }])

/** One place a value names an id: where it sits and how it reads after a rename. */
interface Reference {
  path: TomlPath
  value: string
  rewrite: (newId: string) => string
}

/** Which segment of the address (0-based) names `id` of `table`, or -1. */
function idPosition(
  segments: readonly string[],
  table: string,
  id: string,
  routes: readonly Doc[],
): number {
  const [engine, second, third] = segments
  if (table === 'engine') {
    return segments.length > 1 && engine === id ? 0 : -1
  }
  // A modelless engine's two-segment address names an upstream, not a model.
  const engineRoutes = routes.filter((r) => r.engine === engine)
  const modelless = engineRoutes.length > 0 && engineRoutes.every((r) => r.model === undefined)
  if (table === 'upstream') {
    return second === id && (third !== undefined || modelless) ? 1 : -1
  }
  if (table === 'model' && routes.some((r) => r.engine === engine && r.model === id)) {
    if (third !== undefined) {
      return third === id ? 2 : -1
    }
    return second === id && !modelless ? 1 : -1
  }
  return -1
}

function addressReference(
  address: string,
  table: string,
  id: string,
  routes: readonly Doc[],
): ((newId: string) => string) | undefined {
  const segments = qualifiedSegments(address)
  if (segments === undefined) {
    return undefined
  }
  const position = idPosition(segments, table, id, routes)
  if (position < 0) {
    return undefined
  }
  return (newId) => `@/${segments.map((seg, i) => (i === position ? newId : seg)).join('/')}`
}

function referencesTo(doc: Doc, table: string, id: string): Reference[] {
  const routes = entriesOf(doc, 'route')
  const refs: Reference[] = []
  const direct = (path: TomlPath, value: unknown): void => {
    if (value === id) {
      refs.push({ path, value: id, rewrite: (newId) => newId })
    }
  }
  const address = (path: TomlPath, value: unknown): void => {
    if (typeof value !== 'string') {
      return
    }
    const rewrite = addressReference(value, table, id, routes)
    if (rewrite !== undefined) {
      refs.push({ path, value, rewrite })
    }
  }
  for (const [i, route] of routes.entries()) {
    if (table === 'engine') {
      direct(['route', i, 'engine'], route.engine)
    } else if (table === 'upstream') {
      direct(['route', i, 'upstream'], route.upstream)
    } else if (table === 'model') {
      direct(['route', i, 'model'], route.model)
    }
    address(['route', i, 'vision_bridge'], route.vision_bridge)
    address(['route', i, 'wire_model'], route.wire_model)
  }
  if (table === 'model') {
    for (const [i, engine] of entriesOf(doc, 'engine').entries()) {
      const served = routes.some((r) => r.engine === engine.id && r.model === id)
      if (served) {
        direct(['engine', i, 'default_model'], engine.default_model)
      }
    }
  }
  for (const [i, chain] of entriesOf(doc, 'chain').entries()) {
    for (const [h, hop] of (Array.isArray(chain.hops) ? chain.hops : []).entries()) {
      address(['chain', i, 'hops', h], hop)
    }
  }
  return refs
}

/** Every value that names `id` of `table`, as `route[2].engine`-style locations, for a delete guard. */
export function dependents(src: string, table: string, id: string): string[] {
  return referencesTo(Bun.TOML.parse(src) as Doc, table, id).map((ref) =>
    ref.path.reduce<string>(
      (acc, step) =>
        typeof step === 'number' ? `${acc}[${step}]` : `${acc}${acc === '' ? '' : '.'}${step}`,
      '',
    ),
  )
}

function renameId(doc: Doc, table: string, oldId: string, newId: string): void {
  if (!(ID_TABLES as readonly string[]).includes(table)) {
    throw new Error(`"${table}" entries have no id to rename`)
  }
  const entries = entriesOf(doc, table)
  const entry = entries.find((e) => e.id === oldId)
  if (entry === undefined) {
    throw new Error(`no ${table} "${oldId}"`)
  }
  if (newId === '' || ((table === 'engine' || table === 'upstream') && !ID_RE.test(newId))) {
    throw new Error(`"${newId}" is not a valid ${table} id`)
  }
  if (newId !== oldId && entries.some((e) => e.id === newId)) {
    throw new Error(`${table} "${newId}" already exists`)
  }
  if (table === 'engine' && entry.kind === undefined && entry.spec_dir === undefined) {
    throw new Error(
      `engine "${oldId}" takes its spec from engines/${oldId}/spec.toml, so its id names a directory; set "spec_dir" or "kind" first, or the renamed engine has no spec`,
    )
  }
  // References are computed before the id changes: a model reference is only one if a route still names the old id.
  for (const ref of referencesTo(doc, table, oldId)) {
    setAt(doc, ref.path, ref.rewrite(newId))
  }
  entry.id = newId
}
