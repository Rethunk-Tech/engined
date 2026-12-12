/**
 * `engined install` / `uninstall` on Windows: one per-user Task Scheduler task
 * that starts the door at logon. Registered through the ScheduledTasks module
 * because `schtasks /sc onlogon` needs an elevated shell and this does not;
 * a Windows service would need one too.
 */
import { binExec, type Exec } from './exec.ts'

const TASK_NAME = 'engined'

const quote = (s: string): string => `'${s.replaceAll("'", "''")}'`

export function installScript(exe: string): string {
  return [
    // conhost --headless runs the console exe with no window at all, so the CLI build keeps its output.
    `$a = New-ScheduledTaskAction -Execute 'conhost.exe' -Argument ${quote(`--headless "${exe}"`)}`,
    '$t = New-ScheduledTaskTrigger -AtLogOn -User "$env:USERDOMAIN\\$env:USERNAME"',
    '$s = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)',
    `Register-ScheduledTask -TaskName ${quote(TASK_NAME)} -Action $a -Trigger $t -Settings $s -Force | Out-Null`,
    `Start-ScheduledTask -TaskName ${quote(TASK_NAME)}`,
  ].join('; ')
}

export const uninstallScript = (): string =>
  [
    `Stop-ScheduledTask -TaskName ${quote(TASK_NAME)} -ErrorAction SilentlyContinue`,
    `Unregister-ScheduledTask -TaskName ${quote(TASK_NAME)} -Confirm:$false`,
  ].join('; ')

export async function winTaskExit(
  verb: 'install' | 'uninstall',
  write: (line: string) => void,
  exe: string = process.execPath,
  run: Exec = binExec('powershell.exe'),
): Promise<number> {
  if (process.platform !== 'win32') {
    write(`engined ${verb}: Windows only (Linux uses the systemd --user unit)`)
    return 1
  }
  const script = verb === 'install' ? installScript(exe) : uninstallScript()
  const res = await run(['-NoProfile', '-NonInteractive', '-Command', script])
  if (res.exitCode !== 0) {
    write(`engined ${verb} failed: ${res.stderr.trim() || `exit ${res.exitCode}`}`)
    return 1
  }
  write(
    verb === 'install'
      ? `engined starts at logon (task "${TASK_NAME}") and is running now`
      : `task "${TASK_NAME}" removed`,
  )
  return 0
}
