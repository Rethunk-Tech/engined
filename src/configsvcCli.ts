/** `--configsvc-url` and `--hash-password`: the two operator-facing halves of the config UI's login. */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import process from 'node:process'
import { loadConfig } from './config.ts'
import { ambientEnv } from './env.ts'
import { stateDir } from './paths.ts'
import { errMessage } from './records.ts'

/** The config UI logs exactly `configsvc: <url>` once it is listening; `--configsvc-url` finds that line. */
export const CONFIGSVC_URL_PREFIX = 'configsvc: '

/** The running UI's address, token included, so a second `--open` or `--configsvc-url` can find it without a journal. */
export const configsvcUrlFile = (): string => join(stateDir(), 'configsvc-url')

export function readRunningUrl(): string | undefined {
  try {
    return readFileSync(configsvcUrlFile(), 'utf8').trim() || undefined
  } catch {
    return undefined
  }
}

const CONFIGSVC_UNIT = 'engined-configsvc'
const JOURNAL_TIMEOUT_MS = 10_000
const CR_RE = /\r$/

export interface JournalRead {
  stdout: string
  exitCode: number
}

async function readConfigsvcJournal(): Promise<JournalRead> {
  const proc = Bun.spawn(
    ['journalctl', '--user', '-u', CONFIGSVC_UNIT, '-o', 'cat', '--no-pager'],
    {
      stdout: 'pipe',
      stderr: 'ignore',
      timeout: JOURNAL_TIMEOUT_MS,
      killSignal: 'SIGKILL',
    },
  )
  const stdout = await new Response(proc.stdout).text()
  return { stdout, exitCode: await proc.exited }
}

function configsvcEnabled(): boolean | undefined {
  try {
    return loadConfig().configsvc.enable
  } catch {
    return undefined
  }
}

/** The newest logged URL, or why there is none. */
const WHITESPACE_RE = /\s+/

/** Over SSH, a loopback address only opens on the user's own computer through a tunnel; SSH_CONNECTION's third field is this server's address. */
export function sshTunnelHint(
  address: string,
  sshConnection: string | undefined,
): string | undefined {
  const server = sshConnection?.trim().split(WHITESPACE_RE)[2]
  let url: URL
  try {
    url = new URL(address)
  } catch {
    return
  }
  if (server === undefined || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) {
    return
  }
  return `engined: you are on SSH; to open this from your own computer, run there: ssh -L ${url.port}:127.0.0.1:${url.port} ${server}`
}

export async function configsvcUrlExit(
  write: (line: string) => void,
  readJournal: () => Promise<JournalRead> = readConfigsvcJournal,
  enabled: () => boolean | undefined = configsvcEnabled,
  sshConnection: string | undefined = ambientEnv.SSH_CONNECTION,
): Promise<number> {
  // Windows has no journal: the running UI records its address in the state directory instead.
  if (process.platform === 'win32') {
    const url = readRunningUrl()
    if (url !== undefined) {
      write(url)
      return 0
    }
    process.stderr.write(
      'engined: the config UI is not running: start it with engined --configsvc --open\n',
    )
    return 1
  }
  let journal: JournalRead
  try {
    journal = await readJournal()
  } catch (err) {
    process.stderr.write(`engined: could not read the journal: ${errMessage(err)}\n`)
    return 1
  }
  const url = journal.stdout
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.startsWith(`${CONFIGSVC_URL_PREFIX}http`))
    .at(-1)
  if (url !== undefined) {
    const address = url.slice(CONFIGSVC_URL_PREFIX.length)
    write(address)
    const tunnel = sshTunnelHint(address, sshConnection)
    if (tunnel !== undefined) {
      process.stderr.write(`${tunnel}\n`)
    }
    return 0
  }
  process.stderr.write(
    enabled() === false
      ? 'engined: [configsvc] is not enabled in config.toml: set enable = true, reload, then start engined-configsvc.service\n'
      : `engined: no ${CONFIGSVC_UNIT} URL in the journal: the unit never started or has exited; see systemctl --user status ${CONFIGSVC_UNIT}\n`,
  )
  return 1
}

async function firstStdinLine(): Promise<string> {
  let text = ''
  for await (const chunk of Bun.stdin.stream()) {
    text += new TextDecoder().decode(chunk)
    if (text.includes('\n')) {
      break
    }
  }
  return text.split('\n')[0] ?? ''
}

/** Reads one line and prints its argon2id hash, the form `[configsvc] password_hash` takes. */
export async function hashPasswordExit(
  write: (line: string) => void,
  readLine: () => Promise<string> = firstStdinLine,
): Promise<number> {
  const password = (await readLine()).replace(CR_RE, '')
  if (password === '') {
    process.stderr.write(
      'engined: no password on stdin: pipe one line, for example `read -rs p; echo $p | engined --hash-password`\n',
    )
    return 1
  }
  write(await Bun.password.hash(password, { algorithm: 'argon2id' }))
  return 0
}
