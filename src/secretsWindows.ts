/**
 * The `secret-tool` verbs `secrets.ts` speaks, answered from Windows
 * Credential Manager through `Bun.secrets`. An item an attribute list does not
 * carry `service engined` for (the pre-prefix legacy lookup) is never found:
 * no Windows install ever held one.
 */
import { secrets } from 'bun'
import type { Exec, ExecResult } from './exec.ts'

const ok = (stdout = ''): ExecResult => ({ stdout, stderr: '', exitCode: 0 })
const miss: ExecResult = { stdout: '', stderr: '', exitCode: 1 }

/** `service engined name N username U` pairs, after any `--label=` flag. */
function item(args: readonly string[]): { service: string; name: string } | undefined {
  const pairs = new Map<string, string>()
  const rest = args.filter((a) => !a.startsWith('--'))
  for (let i = 0; i + 1 < rest.length; i += 2) {
    pairs.set(rest[i] as string, rest[i + 1] as string)
  }
  const name = pairs.get('name')
  const username = pairs.get('username')
  if (pairs.get('service') !== 'engined' || name === undefined || username === undefined) {
    return undefined
  }
  return { service: `engined/${name}`, name: username }
}

export const windowsSecretExec: Exec = async ([verb, ...args], stdin) => {
  const target = item(args)
  if (target === undefined) {
    return miss
  }
  try {
    if (verb === 'lookup') {
      const value = await secrets.get(target)
      return value === null ? miss : ok(value)
    }
    if (verb === 'store') {
      await secrets.set({ ...target, value: stdin ?? '' })
      return ok()
    }
    if (verb === 'clear') {
      await secrets.delete(target)
      return ok()
    }
  } catch (err) {
    return { stdout: '', stderr: String(err), exitCode: 1 }
  }
  return { stdout: '', stderr: `unknown verb ${verb}`, exitCode: 2 }
}
