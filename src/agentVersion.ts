import { tmpdir } from 'node:os'
import { type AgenticSpawn, defaultAgenticSpawn } from './agentic.ts'
import { SANDBOX_FIX } from './agenticSandbox.ts'
import { agentCli } from './agents.ts'
import { appContainerEnabled, type WindowsSandboxMode } from './appcontainer.ts'
import { applyAppContainerFloor } from './appcontainerWin.ts'
import type { ExecResult } from './exec.ts'
import { errMessage } from './records.ts'

export interface ObservedVersion {
  ok: boolean
  /** Present only when `ok` -- what the binary itself reports. */
  version?: string
  /** Present only when `!ok` -- why nothing could be observed. */
  error?: string
}

/**
 * What an agent's binary reports RIGHT NOW, which a read-only floor proof must be checked against
 * (not the configured pin) once anything can update itself outside engined (`resolveBinary`). An
 * npm-pinned agent has no such gap: `bunx` fetches and pins together, so the pin is returned with
 * no process spawned. Never a model round trip: `--version` is local and sub-second, so
 * `agenticStatus` can run it every status poll; only the billed probe re-run is gated on it.
 */
export async function observeAgentVersion(
  agent: string,
  configuredVersion: string,
  agenticSpawn: AgenticSpawn = defaultAgenticSpawn,
  windowsSandbox?: WindowsSandboxMode,
): Promise<ObservedVersion> {
  const cli = agentCli(agent)
  if (cli?.resolveBinary === undefined) {
    return { ok: true, version: configuredVersion }
  }
  let binary: string
  try {
    binary = cli.resolveBinary()
  } catch (err) {
    return { ok: false, error: errMessage(err) }
  }
  let spawned: ExecResult
  let cleanup: (() => void) | undefined
  try {
    const argv = [binary, '--version']
    const env: Record<string, string> = {}
    const cwd = tmpdir()
    let spawn = agenticSpawn
    if (process.platform === 'win32') {
      // Never an unsandboxed agent binary on Windows: the version call runs in the same container a request would.
      if (!appContainerEnabled(windowsSandbox)) {
        return { ok: false, error: SANDBOX_FIX.bwrap }
      }
      const floor = applyAppContainerFloor(cli, { workdir: cwd, argv, env, readOnly: [] })
      ;({ spawn, cleanup } = floor)
    }
    spawned = await spawn(argv, { cwd, env, input: '' })
  } catch (err) {
    return { ok: false, error: errMessage(err) }
  } finally {
    cleanup?.()
  }
  const version = spawned.stdout.trim()
  if (spawned.exitCode !== 0 || version === '') {
    return { ok: false, error: `"${binary} --version" did not print a version` }
  }
  return { ok: true, version }
}
