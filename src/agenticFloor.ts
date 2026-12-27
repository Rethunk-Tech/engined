import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { AgenticSpawn } from './agentic.ts'
import { applySandboxFloor, type SandboxFloorInput } from './agenticSandbox.ts'
import type { AgentCli } from './agents.ts'
import type { WindowsSandboxMode } from './appcontainer.ts'
import { appContainerEnabled, isLoopbackUrl } from './appcontainer.ts'
import { applyAppContainerFloor, loopbackMissing } from './appcontainerWin.ts'

type Floor =
  | { argv: string[]; home: string; cleanup: () => void; spawn?: AgenticSpawn }
  | { missing: 'bwrap' | 'pasta' | 'loopback-exemption' }

/** The launch's isolation: the AppContainer on Windows when configured (argv unchanged, its own spawn), otherwise bwrap under pasta. */
export function applyFloor(
  agent: AgentCli,
  input: SandboxFloorInput,
  windowsSandbox: WindowsSandboxMode | undefined,
): Floor {
  if (!appContainerEnabled(windowsSandbox)) {
    return applySandboxFloor(agent, input)
  }
  // An AppContainer reaches 127.0.0.1 only through an exemption an elevated `engined install` adds.
  if (
    Object.values(input.extraEnv ?? {}).some(isLoopbackUrl) &&
    loopbackMissing([agent.id]).length > 0
  ) {
    return { missing: 'loopback-exemption' }
  }
  return {
    argv: input.argv,
    ...applyAppContainerFloor(agent, input),
  }
}

/** The launch's `--append-system-prompt-file` argument, repointed from its placeholder at a file in the launch home. */
export function placeSystemPrompt(argv: string[], home: string, prompt: string): void {
  const promptFile = join(home, 'append-system-prompt')
  writeFileSync(promptFile, prompt)
  const flag = argv.indexOf('--append-system-prompt-file')
  if (flag >= 0) {
    argv[flag + 1] = promptFile
  }
}
