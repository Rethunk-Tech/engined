import { describe, expect, test } from 'bun:test'
import { elevateScript, installScript, uninstallScript, winTaskExit } from './winTask.ts'

describe('winTask', () => {
  test('install registers a logon task for the exe, quoting a path with an apostrophe', () => {
    const script = installScript("C:\\Users\\O'Neil\\AppData\\Local\\engined\\engined.exe")
    expect(script).toContain('-AtLogOn')
    expect(script).toContain("'conhost.exe'")
    expect(script).toContain("O''Neil")
    expect(script).toContain("Register-ScheduledTask -TaskName 'engined'")
    expect(uninstallScript()).toContain("Unregister-ScheduledTask -TaskName 'engined'")
  })

  test('the loopback step runs the exe elevated with --loopback and passes its exit code on', () => {
    const script = elevateScript("C:\\O'Neil\\engined.exe", 'add')
    expect(script).toContain('-Verb RunAs')
    expect(script).toContain("'--loopback','add'")
    expect(script).toContain("O''Neil")
    expect(script).toContain('exit $p.ExitCode')
  })

  test.skipIf(process.platform === 'win32')(
    'refuses off Windows without running anything',
    async () => {
      const lines: string[] = []
      const run = async (): Promise<never> => {
        throw new Error('must not run')
      }
      expect(await winTaskExit('install', (l) => lines.push(l), 'x', run)).toBe(1)
      expect(lines[0]).toContain('Windows only')
    },
  )
})
