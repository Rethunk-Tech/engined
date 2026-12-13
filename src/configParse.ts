/** The primitives every table's parser uses: required value shapes, key sets per table, and the refusal a wrong one earns. Fatal at parse: a daemon serving a config it cannot fully trust is worse than one that refuses to start. */

import { join } from 'node:path'
import { argProblem } from './argRules.ts'
import { ParseError } from './errors/parse.ts'
import { dataHome, expandTilde } from './paths.ts'
import { isRecord } from './records.ts'
import type { ModelCapabilities } from './types.ts'

/** `~/.local/share/` in a config path means engined's data home (`dataHome()`), not the caller's home: it keeps `models_dir` under the data home when `XDG_DATA_HOME` overrides it, which a bare `expandTilde` would miss. Any other tilde path is a literal home reference. */
const XDG_DATA_TILDE_PREFIX = '~/.local/share/'
export function expandConfigPath(p: string): string {
  return p.startsWith(XDG_DATA_TILDE_PREFIX)
    ? join(dataHome(), p.slice(XDG_DATA_TILDE_PREFIX.length))
    : expandTilde(p)
}

/** `setTimeout` takes a signed 32-bit millisecond count; seconds above this clamp to 1 ms. */
const MAX_SETTIMEOUT_SECONDS = 2_147_483

/** The key a diagnostic label ends in, for example `route[0] "role"` or `config "configsvc.port"`; absent when the label names only an entry. */
const LABEL_KEY_RE = /"([^"]+)"$/

function labelKey(label: string): string | undefined {
  return LABEL_KEY_RE.exec(label)?.[1]
}

/** Absent is empty; present-but-not-an-array is a fatal shape error, never a silent zero entries. */
export function asArray(v: unknown, key: string, file: string): unknown[] {
  if (v === undefined) {
    return []
  }
  if (!Array.isArray(v)) {
    throw new ParseError(`"${key}" must be an array of tables`, { file, key })
  }
  return v
}

export function requireString(v: unknown, label: string, file: string): string {
  if (typeof v !== 'string' || v === '') {
    throw new ParseError(`${label} is missing or empty`, { file, key: labelKey(label) })
  }
  return v
}

/** One helper for both optional-typed keys; `kind` selects "string" or "number". */
export function optional<T extends 'string' | 'number' | 'boolean'>(
  v: unknown,
  kind: T,
  label: string,
  file: string,
): (T extends 'string' ? string : T extends 'number' ? number : boolean) | undefined {
  if (v === undefined) {
    return
  }
  if (typeof v !== kind) {
    throw new ParseError(`${label} must be a ${kind}`, { file, key: labelKey(label) })
  }
  return v as T extends 'string' ? string : T extends 'number' ? number : boolean
}

/** Absent stays absent; a present number must be greater than 0. Zero has no documented meaning for any field this helper admits. */
export function optionalPositive(v: unknown, label: string, file: string): number | undefined {
  const n = optional(v, 'number', label, file)
  if (n !== undefined && n <= 0) {
    throw new ParseError(`${label} must be greater than 0`, { file, key: labelKey(label) })
  }
  return n
}

/** A duration multiplied by 1000 for `setTimeout`; above `MAX_SETTIMEOUT_SECONDS` it overflows and becomes 1 ms. */
export function optionalTimeoutSeconds(
  v: unknown,
  label: string,
  file: string,
): number | undefined {
  const n = optionalPositive(v, label, file)
  if (n !== undefined && n > MAX_SETTIMEOUT_SECONDS) {
    throw new ParseError(
      `${label} exceeds the setTimeout ceiling of ${MAX_SETTIMEOUT_SECONDS} seconds`,
      { file, key: labelKey(label) },
    )
  }
  return n
}

const PORT_MAX = 65_535

/** A TCP port: integer 1–65535. Absent uses `fallback`. */
export function parsePort(v: unknown, label: string, file: string, fallback: number): number {
  if (v === undefined) {
    return fallback
  }
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 1 || v > PORT_MAX) {
    throw new ParseError(`${label} must be an integer between 1 and ${PORT_MAX}`, {
      file,
      key: labelKey(label),
    })
  }
  return v
}

/** Absent uses `fallback`. Present must be a positive integer. */
export function parsePositiveInteger(
  v: unknown,
  label: string,
  file: string,
  fallback: number,
): number {
  if (v === undefined) {
    return fallback
  }
  if (typeof v !== 'number' || !Number.isInteger(v) || v <= 0) {
    throw new ParseError(`${label} must be a positive integer`, { file, key: labelKey(label) })
  }
  return v
}

/** `disable = true` is the only value that ever sets the derived flag; absent or `false` both mean "not disabled", so the flag is never explicitly `false`. */
export function parseDisable(
  raw: Record<string, unknown>,
  label: string,
  file: string,
): boolean | undefined {
  return optional(raw.disable, 'boolean', `${label} "disable"`, file) === true ? true : undefined
}

/** Values must be scalar because consumers render them with `String(v)` (`argvFromArgs`, `iniLines`); a nested table would reach the engine as "[object Object]". */

export function asArgs(v: unknown, site: string, file: string): Record<string, unknown> {
  if (v === undefined) {
    return {}
  }
  if (!isRecord(v)) {
    throw new ParseError(`${site} "args" must be a table`, { file, key: 'args' })
  }
  for (const [key, value] of Object.entries(v)) {
    const problem = argProblem(key, value)
    if (problem !== undefined) {
      throw new ParseError(`${site} "args" ${problem}`, { file, key: 'args' })
    }
  }
  return v
}

const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/

/** `[engine.env]`: string values only, because the container receives `KEY=VALUE` text and a TOML number or boolean would silently render in TOML's spelling rather than the operator's. */
export function asEnv(v: unknown, site: string, file: string): Record<string, string> | undefined {
  if (v === undefined) {
    return undefined
  }
  if (!isRecord(v)) {
    throw new ParseError(`${site} "env" must be a table`, { file, key: 'env' })
  }
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(v)) {
    if (!ENV_KEY_RE.test(key)) {
      throw new ParseError(`${site} "env" key "${key}" must match ${ENV_KEY_RE}`, {
        file,
        key: 'env',
      })
    }
    if (typeof value !== 'string') {
      throw new ParseError(`${site} "env" "${key}" must be a string`, { file, key: 'env' })
    }
    out[key] = value
  }
  return out
}

/** Every closed table is checked alike, config and spec: an unread key is a typo, and dropping it defers the failure (a misspelt `images_workflow` surfaces as a refused image request on an apparently configured engine). */
export function assertKnownKeys(
  raw: Record<string, unknown>,
  site: string,
  keys: ReadonlySet<string>,
  file: string,
): void {
  for (const key of Object.keys(raw)) {
    if (!keys.has(key)) {
      throw new ParseError(`${site} has unrecognised key "${key}"`, { file, key })
    }
  }
}

/** Every `[[table]]` entry is checked the same way before any of its fields are read: it must be a table, and an unrecognised key is a typo the operator wants named rather than silently ignored. */
export function requireTable(
  raw: unknown,
  site: string,
  keys: ReadonlySet<string>,
  file: string,
): Record<string, unknown> {
  if (!isRecord(raw)) {
    throw new ParseError(`${site} must be a table`, { file, key: labelKey(site) })
  }
  assertKnownKeys(raw, site, keys, file)
  return raw
}

/** Absent stays absent; present must be an array of strings (empty is a real value). */
export function optionalStringArray(v: unknown, label: string, file: string): string[] | undefined {
  return v === undefined
    ? undefined
    : asArray(v, label, file).map((item, i) => requireString(item, `${label}[${i}]`, file))
}

export function parseCapabilities(
  raw: Record<string, unknown>,
  site: string,
  file: string,
): ModelCapabilities {
  const stringArray = (key: string): string[] | undefined =>
    raw[key] === undefined
      ? undefined
      : asArray(raw[key], `${site} "${key}"`, file).map((v, i) =>
          requireString(v, `${site} "${key}[${i}]"`, file),
        )
  return {
    input: stringArray('input'),
    output: stringArray('output'),
    context_in: optionalPositive(raw.context_in, `${site} "context_in"`, file),
    context_out: optionalPositive(raw.context_out, `${site} "context_out"`, file),
    reasoning: stringArray('reasoning'),
  }
}
