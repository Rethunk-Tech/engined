/**
 * Windows agent sandbox: the agent CLI runs in an AppContainer (a low-box token
 * whose SID is on no ACL but the ones engined adds) inside a kill-on-close Job
 * object. Off unless `windows_sandbox = "appcontainer"`; the Linux floor is
 * `sandbox.ts`'s bwrap table. Driven through `bun:ffi` because it is a handful
 * of calls; the ACL edits shell out to `icacls`, which ships with Windows.
 */

import { win32 } from 'node:path'
import process from 'node:process'

export type WindowsSandboxMode = 'off' | 'appcontainer'

/** Well-known capability SIDs. Only `internetClient` is ever granted: no LAN, no files, no devices. */
export const CAPABILITY_SIDS = { internetClient: 'S-1-15-3-1' } as const

interface AclGrant {
  path: string
  /** icacls rights: modify, or read and execute. */
  access: 'M' | 'RX'
}

export interface AppContainerPlan {
  capabilities: (keyof typeof CAPABILITY_SIDS)[]
  grants: AclGrant[]
}

/**
 * What the container SID is given, mirroring the bwrap table: the workdir, the
 * launch home and (for a bunx agent) the install cache are writable; the
 * executable's directory and the launch's rendered files are read-only; nothing
 * else carries the SID, so everything else is denied.
 */
export function appContainerPlan(input: {
  workdir: string
  home: string
  cache?: string
  exe: string
  readOnly: readonly string[]
  writable?: readonly string[]
}): AppContainerPlan {
  const grants = new Map<string, AclGrant>()
  const add = (path: string, access: AclGrant['access']): void => {
    const key = path.toLowerCase()
    if (grants.get(key)?.access !== 'M') {
      grants.set(key, { path, access })
    }
  }
  for (const path of [input.workdir, input.home, input.cache, ...(input.writable ?? [])]) {
    if (path !== undefined) {
      add(path, 'M')
    }
  }
  add(win32.dirname(input.exe), 'RX')
  for (const path of input.readOnly) {
    add(path, 'RX')
  }
  return { capabilities: ['internetClient'], grants: [...grants.values()] }
}

/**
 * Concurrent launches of one agent each hold a distinct slot, so one launch's ACL cleanup never strips another's.
 * The names are fixed because a loopback exemption belongs to a container SID, which
 * DeriveAppContainerSidFromAppContainerName derives from the name alone: exempting every slot once at install covers every later launch.
 */
export const APPCONTAINER_SLOTS = 8

export function appContainerName(agentId: string, slot: number): string {
  return `engined.${agentId}.${slot}`
}

export const appContainerSlotNames = (agentId: string): string[] =>
  Array.from({ length: APPCONTAINER_SLOTS }, (_, slot) => appContainerName(agentId, slot))

/** The lowest slot not in `busy`, or undefined when all are taken. */
export function freeSlot(busy: ReadonlySet<number>): number | undefined {
  return Array.from({ length: APPCONTAINER_SLOTS }, (_, slot) => slot).find((s) => !busy.has(s))
}

/** `CheckNetIsolation` arguments that add or remove a loopback exemption for a container SID. */
export const loopbackArgs = (verb: 'add' | 'remove', sid: string): string[] => [
  'LoopbackExempt',
  verb === 'add' ? '-a' : '-d',
  `-p=${sid}`,
]

export const LOOPBACK_LIST_ARGS = ['LoopbackExempt', '-s'] as const

/** The AppContainer SIDs a `LoopbackExempt -s` listing names, upper-cased. */
export function parseExemptSids(listing: string): Set<string> {
  return new Set((listing.match(/S-1-15-2(?:-\d+)+/gi) ?? []).map((s) => s.toUpperCase()))
}

/** Host of an upstream URL that an AppContainer reaches only through the loopback exemption. */
export function isLoopbackUrl(url: string | undefined): boolean {
  if (url === undefined) {
    return false
  }
  try {
    const host = new URL(url).hostname
    return host === 'localhost' || host === '[::1]' || host.startsWith('127.')
  } catch {
    return false
  }
}

const NEEDS_QUOTES = /[\s"]/

/** The MSVCRT command-line quoting rule `CommandLineToArgvW` undoes. */
export function quoteArg(arg: string): string {
  if (arg !== '' && !NEEDS_QUOTES.test(arg)) {
    return arg
  }
  let out = '"'
  let slashes = 0
  for (const ch of arg) {
    if (ch === '\\') {
      slashes += 1
      continue
    }
    out += ch === '"' ? `${'\\'.repeat(slashes * 2 + 1)}"` : `${'\\'.repeat(slashes)}${ch}`
    slashes = 0
  }
  return `${out}${'\\'.repeat(slashes * 2)}"`
}

export function commandLine(argv: readonly string[]): string {
  return argv.map(quoteArg).join(' ')
}

/** Home, profile and temp variables moved under the launch home, so an agent left on the operator's profile fails on its own state rather than reading it. */
export function appContainerEnv(home: string, cache?: string): Record<string, string> {
  const roaming = win32.join(home, 'AppData', 'Roaming')
  const local = win32.join(home, 'AppData', 'Local')
  return {
    HOME: home,
    USERPROFILE: home,
    APPDATA: roaming,
    LOCALAPPDATA: local,
    TEMP: win32.join(home, 'tmp'),
    TMP: win32.join(home, 'tmp'),
    XDG_DATA_HOME: win32.join(home, 'data'),
    XDG_CONFIG_HOME: win32.join(home, 'config'),
    XDG_STATE_HOME: win32.join(home, 'state'),
    XDG_CACHE_HOME: win32.join(home, 'cache'),
    ...(cache === undefined ? {} : { BUN_INSTALL: cache }),
  }
}

/** A CreateProcessW environment block: sorted `K=V\0`, doubly terminated, UTF-16. */
export function envBlock(env: Record<string, string>): Uint16Array {
  const text = `${Object.entries(env)
    .sort(([a], [b]) => a.toUpperCase().localeCompare(b.toUpperCase()))
    .map(([k, v]) => `${k}=${v}\0`)
    .join('')}\0`
  return wide(text, false)
}

export function wide(text: string, terminate = true): Uint16Array {
  const out = new Uint16Array(text.length + (terminate ? 1 : 0))
  for (let i = 0; i < text.length; i++) {
    out[i] = text.charCodeAt(i)
  }
  return out
}

/** Whether this launch should use the AppContainer floor. */
export function appContainerEnabled(mode: WindowsSandboxMode | undefined): boolean {
  return process.platform === 'win32' && mode === 'appcontainer'
}
