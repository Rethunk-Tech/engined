/** Direct coverage for gaps `docker.test.ts` leaves in `dockerCommands.ts`: `readLogs`, `readResources`, `checkArtifacts` with an unreachable container, and the image-fix fallback for a `build`-obtain spec with no spec dir. */
import { describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fixWord } from './dockerArgs.ts'
import {
  checkArtifacts,
  checkImage,
  pairRunning,
  readLogs,
  readResources,
} from './dockerCommands.ts'
import { socketPairReader } from './dockerSocket.ts'
import type { Exec, ExecResult } from './exec.ts'
import type { RunnableContainerSpec } from './specTypes.ts'
import { inspectSinglePort } from './test-support.ts'

const SPEC: RunnableContainerSpec = {
  kind: 'openai-http',
  serves: ['chat'],
  env: [],
  command: [],
  upstream: 'self',
  image: 'redis:alpine',
  obtain: 'pull',
  devices: [],
  group_add: [],
  security_opt: [],
  init: false,
  streaming: false,
  volumes: [],
  artifacts: [],
  ready: { path: '/health', status: 200 },
}

function ok(stdout: string, stderr = ''): ExecResult {
  return { stdout, stderr, exitCode: 0 }
}

function fail(stderr: string, exitCode = 1): ExecResult {
  return { stdout: '', stderr, exitCode }
}

describe('checkImage: the fix a missing image reports', () => {
  test('obtain = "pull" always has a runnable fix, regardless of spec source', async () => {
    const exec: Exec = () => Promise.resolve(fail('no such image'))
    const result = await checkImage(exec, SPEC)
    expect(result).toEqual({
      ok: false,
      fix: 'docker pull redis:alpine',
      error: 'redis:alpine: image not present',
    })
  })

  test('obtain = "build" with no spec source names that the image must exist some other way', async () => {
    const exec: Exec = () => Promise.resolve(fail('no such image'))
    const result = await checkImage(exec, { ...SPEC, obtain: 'build' })
    expect(result).toEqual({
      ok: false,
      fix: 'redis:alpine: no Dockerfile to build from -- this image must already exist locally, built some other way',
      error: 'redis:alpine: image not present',
    })
  })

  // sh -c is the POSIX path; Windows quoting is the fixWord test below.
  test.skipIf(process.platform === 'win32')(
    'obtain = "build" quotes its paths, so the line survives sh -c from a folder with a space',
    async () => {
      const dir = join(mkdtempSync(join(tmpdir(), 'engined-build-space-')), 'sp ace')
      mkdirSync(dir)
      try {
        writeFileSync(join(dir, 'Dockerfile'), 'FROM scratch\n')
        writeFileSync(join(dir, 'build-contexts'), 'shared=./shared\n')
        const exec: Exec = () => Promise.resolve(fail('no such image'))
        const result = await checkImage(exec, { ...SPEC, obtain: 'build' }, dir)
        const fix = (result.ok ? undefined : result.fix) ?? ''
        expect(fix).toContain(`--build-context 'shared=${join(dir, 'shared')}'`)
        // "Run it" hands the line to sh -c; printf shows how the shell split it.
        const argv = Bun.spawnSync(['sh', '-c', `printf '%s\\n' ${fix.replace('docker ', '')}`])
        expect(argv.stdout.toString().split('\n').slice(-3, -1)).toEqual([
          join(dir, 'Dockerfile'),
          dir,
        ])
      } finally {
        rmSync(dirname(dir), { recursive: true, force: true })
      }
    },
  )

  test('a docker that does not answer is reported as unreachable, not as a missing image', async () => {
    const exec: Exec = () =>
      Promise.resolve(fail('permission denied while trying to connect to the docker API'))
    const result = await checkImage(exec, SPEC)
    expect(result).toMatchObject({
      ok: false,
      error: 'docker is not reachable: permission denied while trying to connect to the docker API',
    })
    expect(result.ok === false && result.fix).toContain('usermod -aG docker')
  })

  test('image present resolves the exposed port', async () => {
    const exec: Exec = () => Promise.resolve(inspectSinglePort(6379))
    expect(await checkImage(exec, SPEC)).toEqual({ ok: true, containerPort: 6379 })
  })
})

describe('checkArtifacts: a volume the container itself cannot reach', () => {
  const DockerStartFailureExitCode = 125
  const specWithArtifact: RunnableContainerSpec = {
    ...SPEC,
    // No volume covers this path, so the check falls through to a one-shot
    // container rather than a host `stat`.
    artifacts: [
      { path: '/models/x.gguf', obtain: 'curl -o /models/x.gguf https://example/x.gguf' },
    ],
  }

  test('docker refusing to start the check container is reported distinctly from the artifact just being absent', async () => {
    const exec: Exec = () =>
      Promise.resolve(fail('OCI runtime create failed', DockerStartFailureExitCode))
    const result = await checkArtifacts(exec, specWithArtifact)
    expect(result).toEqual({
      ok: false,
      error: 'redis:alpine: could not check artifact /models/x.gguf (volume unreachable)',
    })
  })

  test('any other non-zero exit reports the artifact as missing, carrying its own obtain command as the fix', async () => {
    const exec: Exec = () => Promise.resolve(fail('no such file', 1))
    const result = await checkArtifacts(exec, specWithArtifact)
    expect(result).toEqual({
      ok: false,
      fix: specWithArtifact.artifacts[0]?.obtain,
      error: 'redis:alpine: artifact missing at /models/x.gguf',
    })
  })

  test('a present artifact resolves ok', async () => {
    const exec: Exec = () => Promise.resolve(ok(''))
    expect(await checkArtifacts(exec, specWithArtifact)).toEqual({ ok: true })
  })
})

describe('readLogs', () => {
  test('stdout and stderr are merged, and a trailing blank line from the final newline is dropped', async () => {
    const exec: Exec = () => Promise.resolve(ok('out-1\nout-2\n', 'err-1\n'))
    const result = await readLogs(exec, 'engined-x', 200)
    expect(result).toEqual({ ok: true, lines: ['out-1', 'out-2', 'err-1'] })
  })

  test('a failing docker logs surfaces stderr as the error', async () => {
    const exec: Exec = () => Promise.resolve(fail('No such container: engined-x'))
    expect(await readLogs(exec, 'engined-x', 200)).toEqual({
      ok: false,
      error: 'No such container: engined-x',
    })
  })
})

describe('readResources', () => {
  test('a failing docker exec surfaces stderr as the error', async () => {
    const exec: Exec = () => Promise.resolve(fail('container not running'))
    expect(await readResources(exec, 'engined-x')).toEqual({
      ok: false,
      error: 'container not running',
    })
  })

  test('a successful probe with no DRM device reports memory and null graphics', async () => {
    const exec: Exec = () => Promise.resolve(ok('1048576\nno-dri\n'))
    expect(await readResources(exec, 'engined-x')).toEqual({
      ok: true,
      resources: { memory_bytes: 1_048_576, graphics_bytes: null },
    })
  })
})

describe('pairRunning over the docker socket', () => {
  const running = new Map<string, boolean>()
  const dir = mkdtempSync(join(tmpdir(), 'engined-sock-'))
  const sock = join(dir, 'docker.sock')
  const server = Bun.serve({
    unix: sock,
    fetch: (req) => {
      const name = decodeURIComponent(new URL(req.url).pathname.split('/')[2] ?? '')
      const state = running.get(name)
      return state === undefined
        ? new Response('no such container', { status: 404 })
        : Response.json({ State: { Running: state } })
    },
  })
  const noCli: Exec = async () => {
    throw new Error('the CLI must not be spawned')
  }
  const cliSaysRunning: Exec = async () => ({ stdout: 'true\ntrue\n', stderr: '', exitCode: 0 })

  test('both halves running, one stopped, one absent', async () => {
    const read = socketPairReader(sock)
    running.set('x', true)
    running.set('x.proxy', true)
    expect(await pairRunning(noCli, 'x', read)).toBe(true)
    running.set('x.proxy', false)
    expect(await pairRunning(noCli, 'x', read)).toBe(false)
    running.delete('x.proxy')
    expect(await pairRunning(noCli, 'x', read)).toBe(false)
    server.stop(true)
  })

  test('an unreadable socket falls back to the CLI', async () => {
    const read = socketPairReader(join(dir, 'absent.sock'))
    expect(await pairRunning(cliSaysRunning, 'x', read)).toBe(true)
  })
})

test('a fix line quotes for the shell it is pasted into: POSIX quotes here, double quotes only around whitespace on Windows', () => {
  const real = Object.getOwnPropertyDescriptor(process, 'platform')
  try {
    Object.defineProperty(process, 'platform', { value: 'linux' })
    expect(fixWord('/a b/Dockerfile')).toBe("'/a b/Dockerfile'")
    Object.defineProperty(process, 'platform', { value: 'win32' })
    expect(fixWord('D:\\a\\engines\\whisper')).toBe('D:\\a\\engines\\whisper')
    expect(fixWord('C:\\Users\\O Neil\\engines')).toBe('"C:\\Users\\O Neil\\engines"')
  } finally {
    if (real) {
      Object.defineProperty(process, 'platform', real)
    }
  }
})
