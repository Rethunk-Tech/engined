import process from 'node:process'
import { AGENT_IDS } from './agents.ts'
import { setLoopbackExemptions } from './appcontainerWin.ts'

/** The elevated half of `engined install` / `uninstall`: one CheckNetIsolation call per agent slot. */
export function loopbackExit(verb: string | undefined, write: (line: string) => void): number {
  if (process.platform !== 'win32') {
    write('engined --loopback: Windows only')
    return 1
  }
  if (verb !== 'add' && verb !== 'remove') {
    write('usage: engined --loopback add|remove')
    return 1
  }
  const failures = setLoopbackExemptions(verb, AGENT_IDS)
  for (const line of failures) {
    write(line)
  }
  return failures.length === 0 ? 0 : 1
}
