import { expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, win32 } from 'node:path'
import { agentCli } from './agents.ts'
import {
  appContainerEnabled,
  appContainerEnv,
  appContainerName,
  appContainerPlan,
  commandLine,
  envBlock,
  quoteArg,
} from './appcontainer.ts'
import { applyAppContainerFloor } from './appcontainerWin.ts'
import { envString } from './env.ts'

test('plan: workdir, home and cache writable, exe dir and rendered files read-only, internetClient only', () => {
  const plan = appContainerPlan({
    workdir: 'C:\\work',
    home: 'C:\\state\\launch-1',
    cache: 'C:\\state\\cache',
    exe: 'C:\\bun\\bunx.exe',
    readOnly: ['C:\\state\\mcp.json', 'C:\\WORK'],
  })
  expect(plan.capabilities).toEqual(['internetClient'])
  expect(plan.grants).toEqual([
    { path: 'C:\\work', access: 'M' },
    { path: 'C:\\state\\launch-1', access: 'M' },
    { path: 'C:\\state\\cache', access: 'M' },
    { path: 'C:\\bun', access: 'RX' },
    { path: 'C:\\state\\mcp.json', access: 'RX' },
  ])
})

test('plan: cursor installed under %LOCALAPPDATA%\\cursor-agent gets its whole tree read-only through the exe directory', () => {
  const plan = appContainerPlan({
    workdir: 'C:\\work',
    home: 'C:\\state\\h',
    exe: 'C:\\Users\\a\\AppData\\Local\\cursor-agent\\agent.exe',
    readOnly: [],
  })
  expect(plan.grants).toContainEqual({
    path: 'C:\\Users\\a\\AppData\\Local\\cursor-agent',
    access: 'RX',
  })
})

test('command line quoting round-trips the MSVCRT rules', () => {
  expect(quoteArg('plain')).toBe('plain')
  expect(quoteArg('')).toBe('""')
  expect(quoteArg('a b')).toBe('"a b"')
  expect(quoteArg('say "hi"')).toBe('"say \\"hi\\""')
  expect(quoteArg('C:\\dir with\\')).toBe('"C:\\dir with\\\\"')
  expect(commandLine(['a.exe', 'x y'])).toBe('a.exe "x y"')
})

test('env block is sorted, NUL-separated and doubly terminated; the home moves under the launch home', () => {
  const block = envBlock({ b: '2', A: '1' })
  expect(String.fromCharCode(...block)).toBe('A=1\0b=2\0\0')
  const env = appContainerEnv('C:\\h', 'C:\\c')
  expect(env.USERPROFILE).toBe('C:\\h')
  expect(env.APPDATA).toBe(win32.join('C:\\h', 'AppData', 'Roaming'))
  expect(env.BUN_INSTALL).toBe('C:\\c')
  expect(appContainerName('claude', 'ab')).toBe('engined.claude.ab')
})

test('the AppContainer floor is used only on Windows with the key on', () => {
  expect(appContainerEnabled('off')).toBe(false)
  expect(appContainerEnabled(undefined)).toBe(false)
  expect(appContainerEnabled('appcontainer')).toBe(process.platform === 'win32')
})

// The first real-Windows evidence: needs icacls and the AppContainer APIs.
test.skipIf(process.platform !== 'win32')(
  'a container process runs in its workdir and cannot write outside it',
  async () => {
    const root = mkdtempSync(join(tmpdir(), 'engined-ac-'))
    const workdir = join(root, 'work')
    const outside = join(root, 'outside')
    mkdirSync(workdir)
    mkdirSync(outside)
    const env: Record<string, string> = { SystemRoot: envString('SystemRoot') ?? 'C:\\Windows' }
    const cmd = `${env.SystemRoot}\\System32\\cmd.exe`
    const floor = applyAppContainerFloor(
      agentCli('claude') as NonNullable<ReturnType<typeof agentCli>>,
      {
        workdir,
        argv: [cmd],
        env,
        readOnly: [],
      },
    )
    try {
      const run = (script: string) =>
        floor.spawn([cmd, '/c', script], { cwd: workdir, env, input: '' })
      const inside = await run('echo hello> inside.txt && type inside.txt')
      expect(inside.exitCode).toBe(0)
      expect(inside.stdout).toContain('hello')
      const breakout = await run(`echo no> "${join(outside, 'x.txt')}"`)
      expect(breakout.exitCode).not.toBe(0)
      expect(existsSync(join(outside, 'x.txt'))).toBe(false)
    } finally {
      floor.cleanup()
      rmSync(root, { recursive: true, force: true })
    }
  },
  60_000,
)
