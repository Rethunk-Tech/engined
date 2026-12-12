/**
 * Resolves a `SecretRef` against the desktop keyring at request time. Never
 * cached across requests: a `--user` unit boots before the login keyring is
 * unlocked by PAM, so a cached failure would need a reload to clear once the
 * operator signs in. Always `secret-tool lookup`, never `search` — `search`
 * printed a live key to stdout during this design.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { binExec, type Exec } from './exec.ts'
import { stateDir, writeFileAtomic } from './paths.ts'
import { errMessage } from './records.ts'
import { windowsSecretExec } from './secretsWindows.ts'
import type { SecretRef } from './types.ts'

type SecretOutcome =
  | { ok: true; value: string }
  | { ok: false; reason: 'missing'; fix: string }
  | { ok: false; reason: 'locked'; fix: string }

const secretExec: Exec = process.platform === 'win32' ? windowsSecretExec : binExec('secret-tool')

type KeyringRef = Pick<SecretRef, 'service' | 'username'>

/**
 * Every item engined reads, writes or clears carries `service engined`, and a
 * config's `service` becomes the `name` attribute under it. A lookup or clear
 * matches only items holding all the given attributes, so no config can point
 * engined at another program's login item.
 */
export const ENGINED_KEYRING_SERVICE = 'engined'

function attributes(ref: KeyringRef): string[] {
  return ['service', ENGINED_KEYRING_SERVICE, 'name', ref.service, 'username', ref.username]
}

const label = (ref: KeyringRef): string => `engined ${ref.service}/${ref.username}`

function storeFix(ref: KeyringRef): string {
  if (process.platform === 'win32') {
    return `store the key for ${ref.service}/${ref.username} from the config UI (engined --configsvc)`
  }
  return `secret-tool store --label='${label(ref)}' ${attributes(ref).join(' ')}`
}

/**
 * Secrets stored before the prefix sit at `service <service> username
 * <username>`, where nothing tells engined's own item from another program's.
 * Only the refs the config named the first time a prefixed build ran may be
 * read there, until the copy lands; a ref first named later never is.
 */
function legacySecretsFile(): string {
  return join(stateDir(), 'keyring-legacy.json')
}

const refKey = (ref: KeyringRef): string => JSON.stringify([ref.service, ref.username])

/**
 * The refs a prefixed build found on disk, or `undefined` when the file is
 * there but does not parse. Treating that as an empty list would read as
 * "nothing left to move", skip a migration that has not run, and leave the
 * old item where no later read will look for it again.
 */
function pendingLegacy(file: string): string[] | undefined {
  let text: string
  try {
    text = readFileSync(file, 'utf8')
  } catch {
    // No file is the ordinary case: a fresh install has nothing to move.
    return []
  }
  try {
    const parsed: unknown = JSON.parse(text)
    return Array.isArray(parsed) ? parsed.filter((k): k is string => typeof k === 'string') : []
  } catch (err) {
    process.stderr.write(
      `keyring: ${file} does not parse, skipping the move from the old item: ${errMessage(err)}\n`,
    )
    return undefined
  }
}

/** Records the config's refs as movable, once: a file already there is never widened. */
export function seedLegacySecrets(
  config: {
    upstreams: readonly { secret?: KeyringRef }[]
    potluck?: { secret: KeyringRef }
  },
  file: string = legacySecretsFile(),
): void {
  const refs = [
    ...config.upstreams.flatMap((u) => (u.secret === undefined ? [] : [refKey(u.secret)])),
    ...(config.potluck === undefined ? [] : [refKey(config.potluck.secret)]),
  ]
  try {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, JSON.stringify([...new Set(refs)]), { flag: 'wx' })
  } catch (err) {
    if (!(err instanceof Error && 'code' in err && err.code === 'EEXIST')) {
      process.stderr.write(`keyring: could not record which secrets to move: ${errMessage(err)}\n`)
    }
  }
}

function settleLegacy(ref: KeyringRef, file: string): void {
  const pending = pendingLegacy(file)
  if (pending?.includes(refKey(ref))) {
    writeFileAtomic(file, JSON.stringify(pending.filter((k) => k !== refKey(ref))))
  }
}

/** A hit lives this long; a 401/403 from the upstream, or a store/clear in this process, drops it sooner. */
const SECRET_TTL_MS = 60_000
const secretCache = new Map<string, { value: string; at: number; exec: Exec }>()

/** Forgets one ref's cached value. */
export function forgetSecret(ref: KeyringRef): void {
  secretCache.delete(refKey(ref))
}

/**
 * `resolveSecret` for the request path: only a found secret is remembered, so
 * a locked or missing keyring is looked up again on the next call and a
 * keyring unlocked after boot recovers without a reload.
 */
export async function resolveSecretCached(
  ref: KeyringRef,
  exec: Exec = secretExec,
): Promise<SecretOutcome> {
  const key = refKey(ref)
  const hit = secretCache.get(key)
  if (hit !== undefined && hit.exec === exec && Date.now() - hit.at < SECRET_TTL_MS) {
    return { ok: true, value: hit.value }
  }
  const outcome = await resolveSecret(ref, exec)
  if (outcome.ok) {
    secretCache.set(key, { value: outcome.value, at: Date.now(), exec })
  } else {
    secretCache.delete(key)
  }
  return outcome
}

const LOCKED_FIX = 'keyring is locked; resolves automatically once the operator signs in'

/** The prefixed item, or on a miss, a pending ref's old item moved under the prefix. */
export async function resolveSecret(
  ref: KeyringRef,
  exec: Exec = secretExec,
  legacyFile: string = legacySecretsFile(),
): Promise<SecretOutcome> {
  const outcome = await lookup(ref, exec, attributes(ref))
  if (outcome.ok || outcome.reason === 'locked') {
    return outcome
  }
  const pending = pendingLegacy(legacyFile)
  if (pending === undefined || !pending.includes(refKey(ref))) {
    return outcome
  }
  const legacy = await lookup(ref, exec, ['service', ref.service, 'username', ref.username])
  // A miss stays pending: one empty answer must not strand an old item that a later read could find.
  if (legacy.ok) {
    await storeSecret(ref, legacy.value, exec, legacyFile)
    return legacy
  }
  return outcome
}

async function lookup(ref: KeyringRef, exec: Exec, attrs: string[]): Promise<SecretOutcome> {
  const result = await exec(['lookup', ...attrs])
  const value = result.stdout.trim()
  if (result.exitCode === 0 && value.length > 0) {
    return { ok: true, value }
  }
  /**
   * `secret-tool` prints nothing on either stream for a clean "no such item".
   * Any real service or unlock-prompt failure lands a message on stderr, so
   * a non-empty stderr is the locked/unavailable signal and an empty one is
   * a genuinely missing entry. Recorded from `secret-tool lookup` against a
   * nonexistent entry (exit 1, empty stdout, empty stderr) versus against an
   * unreachable Secret Service (exit 1, empty stdout, `secret-tool: Could not
   * connect: …` on stderr).
   */
  if (result.stderr.trim().length > 0) {
    return { ok: false, reason: 'locked', fix: LOCKED_FIX }
  }
  return { ok: false, reason: 'missing', fix: storeFix(ref) }
}

/** The value goes on stdin, never argv: argv is world-readable in /proc. Replaces an item with the same attributes. */
export async function storeSecret(
  ref: KeyringRef,
  value: string,
  exec: Exec = secretExec,
  legacyFile: string = legacySecretsFile(),
): Promise<{ ok: boolean; error?: string }> {
  forgetSecret(ref)
  const result = await exec(['store', `--label=${label(ref)}`, ...attributes(ref)], value)
  if (result.exitCode !== 0) {
    return { ok: false, error: result.stderr.trim() || `exit ${result.exitCode}` }
  }
  settleLegacy(ref, legacyFile)
  return { ok: true }
}

/**
 * Drops the prefixed item and never the old one, which another program may
 * share. Already-absent is success: `secret-tool clear` exits 1 with empty
 * stderr when there is nothing to delete.
 */
export async function clearSecret(
  ref: KeyringRef,
  exec: Exec = secretExec,
  legacyFile: string = legacySecretsFile(),
): Promise<{ ok: boolean; error?: string }> {
  forgetSecret(ref)
  settleLegacy(ref, legacyFile)
  const result = await exec(['clear', ...attributes(ref)])
  const stderr = result.stderr.trim()
  return result.exitCode === 0 || stderr === '' ? { ok: true } : { ok: false, error: stderr }
}
