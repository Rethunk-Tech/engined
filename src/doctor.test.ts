import { expect, test } from 'bun:test'
import { doctorExit, formatDoctor, runDoctor } from './doctor.ts'
import { config, ENGINES_ROOT, engine, route } from './test-support.ts'

// Windows runs its own doctor (runWindowsDoctor), so the Linux check list is not produced there.
const posixTest = process.platform === 'win32' ? test.skip : test

const OK = { stdout: '27.0.1\n', stderr: '', exitCode: 0 }
const healthy = {
  run: async () => OK,
  exists: () => true,
  which: (cmd: string) => `/usr/bin/${cmd}`,
  agentVersion: async () => ({ ok: true, version: '2026.10' }),
  portFree: async () => true,
  enginedOn: async () => false,
  readable: () => true,
  loadConfig: () => config({ engines: [engine({ id: 'llama', models_dir: '/models' })] }),
  claudeLogin: () => undefined,
  cursorStatus: async () => '✓ Logged in as someone',
  cursorLoginInKeyring: () => false,
}

posixTest('a healthy host passes every check, including per-engine models_dir', async () => {
  const report = await runDoctor(healthy)
  expect(report.ok).toBe(true)
  expect(report.checks.map((c) => c.id)).toContain('models_dir llama')
  expect(report.checks.map((c) => c.id)).toEqual(
    expect.arrayContaining([
      'docker',
      '/dev/kfd',
      'bwrap',
      'agent cursor',
      'keyring',
      'listen_port',
    ]),
  )
})

posixTest(
  'failures name their fix; a held port is fine only when an engined holds it; no config skips the config checks',
  async () => {
    const sick = await runDoctor({
      ...healthy,
      run: async () => ({ stdout: '', stderr: 'permission denied', exitCode: 1 }),
      exists: (path) => path !== '/dev/kfd',
      which: () => null,
      agentVersion: async () => ({ ok: false, error: 'not found' }),
      portFree: async () => false,
      readable: () => false,
      claudeLogin: () => 'no Claude login',
      enginesRoot: ENGINES_ROOT,
      loadConfig: () =>
        config({
          engines: [
            engine({ id: 'llama', models_dir: '/models' }),
            engine({ id: 'claude' }),
            engine({ id: 'cursor' }),
          ],
          cursor_secret: { service: 'cursor', username: 'api-key' },
        }),
    })
    const failed = sick.checks.filter((c) => !c.ok)
    expect(failed.map((c) => c.id)).toEqual(
      expect.arrayContaining([
        'docker',
        '/dev/kfd',
        'bwrap',
        'pasta',
        'agent cursor',
        'agent claude',
        'keyring',
        'listen_port',
        'models_dir llama',
      ]),
    )
    expect(failed.every((c) => c.fix !== undefined)).toBe(true)
    expect(formatDoctor(sick)).toContain(
      'FAIL docker: docker did not answer: permission denied\n     fix:',
    )

    const held = await runDoctor({
      ...healthy,
      portFree: async () => false,
      enginedOn: async () => true,
    })
    expect(held.checks.find((c) => c.id === 'listen_port')?.ok).toBe(true)

    const noConfig = await runDoctor({
      ...healthy,
      loadConfig: () => {
        throw new Error('cannot read config')
      },
    })
    expect(noConfig.ok).toBe(true)
    expect(noConfig.checks.at(-1)).toMatchObject({ id: 'config', skipped: true })
  },
)

posixTest(
  'a disabled agentic engine skips its agent check, and an enabled one still fails',
  async () => {
    const base = {
      ...healthy,
      enginesRoot: ENGINES_ROOT,
      which: (cmd: string) => (cmd === 'bwrap' ? null : `/usr/bin/${cmd}`),
      agentVersion: async (agent: string) =>
        agent === 'cursor' || agent === 'opencode'
          ? { ok: false as const, error: 'not found' }
          : { ok: true as const, version: '1' },
    }
    const disabled = await runDoctor({
      ...base,
      loadConfig: () =>
        config({
          engines: [
            engine({ id: 'llama', models_dir: '/models' }),
            engine({ id: 'claude', disabled: true }),
            engine({ id: 'cursor', disabled: true }),
            engine({ id: 'opencode', disabled: true }),
          ],
        }),
    })
    expect(disabled.checks.find((c) => c.id === 'agent cursor')).toMatchObject({
      ok: true,
      skipped: true,
      detail: 'its engine is disabled',
    })
    expect(disabled.checks.find((c) => c.id === 'bwrap')).toMatchObject({
      ok: true,
      skipped: true,
    })
    expect(disabled.checks.find((c) => c.id === 'agent claude')?.ok).toBe(true)
    expect(disabled.ok).toBe(true)

    const enabled = await runDoctor({
      ...base,
      loadConfig: () =>
        config({
          engines: [engine({ id: 'cursor' })],
        }),
    })
    expect(enabled.checks.find((c) => c.id === 'agent cursor')).toMatchObject({
      ok: false,
      detail: 'not found',
    })
    expect(enabled.checks.find((c) => c.id === 'bwrap')?.ok).toBe(false)
  },
)

test('--doctor --json prints schema first and keeps the report fields', async () => {
  const lines: string[] = []
  const code = await doctorExit(true, (line) => lines.push(line), healthy)
  expect(code).toBe(0)
  const parsed = JSON.parse(lines[0] ?? '') as { schema: number; ok: boolean; checks: unknown[] }
  expect(Object.keys(parsed)[0]).toBe('schema')
  expect(parsed.schema).toBe(1)
  expect(parsed.ok).toBe(true)
  expect(Array.isArray(parsed.checks)).toBe(true)
})

posixTest('a check nothing in the config needs is skipped, not failed', async () => {
  const claudeOnly = await runDoctor({
    ...healthy,
    enginesRoot: ENGINES_ROOT,
    run: async () => ({ stdout: '', stderr: 'permission denied', exitCode: 1 }),
    exists: () => false,
    which: (cmd: string) => (cmd === 'secret-tool' ? null : `/usr/bin/${cmd}`),
    agentVersion: async () => ({ ok: false, error: 'not found' }),
    loadConfig: () => config({ engines: [engine({ id: 'claude' })] }),
  })
  const skipped = claudeOnly.checks.filter((c) => c.skipped).map((c) => c.id)
  expect(skipped).toEqual(
    expect.arrayContaining(['docker', '/dev/kfd', '/dev/dri', 'keyring', 'agent cursor']),
  )
  expect(claudeOnly.ok).toBe(true)
  const docker = claudeOnly.checks.find((c) => c.id === 'docker')
  expect(docker?.detail).toContain('a local model engine added later would fail')
  expect(docker?.fix).toBeDefined()
  const signedOut = await runDoctor({
    ...healthy,
    enginesRoot: ENGINES_ROOT,
    claudeLogin: () => 'no Claude login',
    loadConfig: () => config({ engines: [engine({ id: 'claude' })] }),
  })
  expect(signedOut.checks.find((c) => c.id === 'agent claude')).toMatchObject({
    ok: false,
    detail: 'not signed in: no Claude login',
  })
  const keyed = await runDoctor({
    ...healthy,
    enginesRoot: ENGINES_ROOT,
    claudeLogin: () => 'no Claude login',
    loadConfig: () =>
      config({
        engines: [engine({ id: 'claude' })],
        routes: [route({ engine: 'claude', upstream: 'openrouter-anthropic' })],
      }),
  })
  expect(keyed.checks.find((c) => c.id === 'agent claude')?.ok).toBe(true)
  const ambient = await runDoctor({
    ...healthy,
    enginesRoot: ENGINES_ROOT,
    claudeLogin: () => 'no Claude login',
    loadConfig: () =>
      config({
        engines: [engine({ id: 'claude' })],
        routes: [
          route({ engine: 'claude', upstream: 'openrouter-anthropic' }),
          route({ engine: 'claude', upstream: null }),
        ],
      }),
  })
  expect(ambient.checks.find((c) => c.id === 'agent claude')?.ok).toBe(false)
})

posixTest(
  'an installed cursor that is not signed in fails, unless cursor_secret signs it in',
  async () => {
    const signedOut = {
      ...healthy,
      enginesRoot: ENGINES_ROOT,
      cursorStatus: async () => 'Not logged in',
    }
    const plain = await runDoctor({
      ...signedOut,
      loadConfig: () => config({ engines: [engine({ id: 'cursor' })] }),
    })
    expect(plain.checks.find((c) => c.id === 'agent cursor')).toMatchObject({ ok: false })
    const keyed = await runDoctor({
      ...signedOut,
      loadConfig: () =>
        config({
          engines: [engine({ id: 'cursor' })],
          cursor_secret: { service: 'cursor', username: 'api-key' },
        }),
    })
    expect(keyed.checks.find((c) => c.id === 'agent cursor')?.ok).toBe(true)
    const keyring = await runDoctor({
      ...signedOut,
      cursorStatus: async () => 'Logged in',
      cursorLoginInKeyring: () => true,
      loadConfig: () => config({ engines: [engine({ id: 'cursor' })] }),
    })
    expect(keyring.checks.find((c) => c.id === 'agent cursor')).toMatchObject({ ok: false })
  },
)

posixTest(
  'docker without BuildKit fails buildx only for an engine whose build needs it',
  async () => {
    const noBuildx = {
      ...healthy,
      enginesRoot: ENGINES_ROOT,
      run: async (_cmd: string, args: readonly string[]) =>
        args[0] === 'buildx'
          ? { stdout: '', stderr: "docker: 'buildx' is not a docker command.", exitCode: 1 }
          : { stdout: '29.0.0', stderr: '', exitCode: 0 },
    }
    const kokoro = await runDoctor({
      ...noBuildx,
      loadConfig: () => config({ engines: [engine({ id: 'kokoro' })] }),
    })
    expect(kokoro.checks.find((c) => c.id === 'buildx')).toMatchObject({
      ok: false,
      fix: expect.stringContaining('docker-buildx'),
    })
    // llama's Dockerfile has no BuildKit-only step, so the legacy builder builds it.
    const llama = await runDoctor({
      ...noBuildx,
      loadConfig: () => config({ engines: [engine({ id: 'llama' })] }),
    })
    expect(llama.checks.find((c) => c.id === 'buildx')).toMatchObject({
      ok: true,
      skipped: true,
      wouldFail: true,
    })
  },
)
