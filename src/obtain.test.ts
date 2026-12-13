import { expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createDoor } from './main.ts'
import { obtainStream } from './obtain.ts'
import { BUNX, config, engine, makeTestRoot, writeEngineSpec } from './test-support.ts'

// obtain commands run under sh -c, which Windows does not have.
const posixTest = process.platform === 'win32' ? test.skip : test

const TEST_ROOT = makeTestRoot('engined-obtain-')

function spec(artifacts: string): string {
  return [
    'kind = "tts"',
    'upstream = "self"',
    'image = "probe:local"',
    'obtain = "build"',
    'serves = ["/openai/v1/audio/speech"]',
    'command = []',
    '',
    artifacts,
    '[ready]',
    'path   = "/health"',
    'status = 200',
  ].join('\n')
}

const post = (id: string) =>
  new Request(`http://127.0.0.1:29200/engined/v1/engines/${id}/obtain`, { method: 'POST' })

posixTest(
  'obtain streams the missing artifact commands, skips what is present, and refuses a second run',
  async () => {
    const root = mkdtempSync(join(TEST_ROOT, 'engines-'))
    const models = mkdtempSync(join(TEST_ROOT, 'models-'))
    const volume = `[[volume]]\nname = '${models}'\npath = "/models"\n`
    writeEngineSpec(
      root,
      'fetcher',
      spec(
        `${volume}[[artifact]]\npath = "/models/out.txt"\nobtain = "printf 'hello\\\\n' > ${models}/out.txt; echo fetched; echo warn >&2"\n`,
      ),
    )
    writeEngineSpec(
      root,
      'slow',
      spec(
        `${volume}[[artifact]]\npath = "/models/slow.txt"\nobtain = "while [ ! -e ${models}/release ]; do sleep 0.01; done; printf x > ${models}/slow.txt"\n`,
      ),
    )
    writeEngineSpec(root, 'bare', spec(''))
    const door = createDoor(
      config({
        engines: [engine({ id: 'fetcher' }), engine({ id: 'slow' }), engine({ id: 'bare' })],
      }),
      { enginesRoot: root, bunx: BUNX },
      { usageStateRoot: join(TEST_ROOT, 'usage') },
    )

    const missingOf = async (id: string) => {
      const list = (await (
        await door.fetch(new Request('http://127.0.0.1:29200/engined/v1/engines'))
      ).json()) as { engines: { id: string; missing?: boolean }[] }
      return list.engines.find((e) => e.id === id)?.missing
    }
    expect(await missingOf('fetcher')).toBe(true)
    expect(await missingOf('bare')).toBeUndefined()

    const ran = await door.fetch(post('fetcher'))
    expect(ran.headers.get('content-type')).toBe('text/event-stream')
    const body = await ran.text()
    expect(body).toContain('event: line\ndata: {"step":0,"stream":"stdout","line":"fetched"}')
    expect(body).toContain('"stream":"stderr","line":"warn"')
    expect(body).toContain('event: exit\ndata: {"exitCode":0,"steps":1}')
    expect(existsSync(join(models, 'out.txt'))).toBe(true)
    expect(await missingOf('fetcher')).toBeUndefined()

    const again = await (await door.fetch(post('fetcher'))).text()
    expect(again).toContain('event: exit\ndata: {"exitCode":0,"steps":0}')

    expect((await door.fetch(post('bare'))).status).toBe(404)
    expect((await door.fetch(post('nobody'))).status).toBe(404)

    const first = await door.fetch(post('slow'))
    expect((await door.fetch(post('slow'))).status).toBe(409)
    writeFileSync(join(models, 'release'), '')
    expect(await first.text()).toContain('"exitCode":0')
    expect((await door.fetch(post('slow'))).status).toBe(200)
  },
)

const FETCH = join(import.meta.dir, '..', 'engines', 'whisper', 'fetch.sh')

test('fetch.sh leaves the destination only for bytes matching the pinned digest', () => {
  const dir = mkdtempSync(join(TEST_ROOT, 'fetch-'))
  const src = join(dir, 'src.bin')
  writeFileSync(src, 'weights')
  const sha = new Bun.CryptoHasher('sha256').update('weights').digest('hex')
  const run = (dest: string, digest: string) =>
    Bun.spawnSync(['sh', FETCH, dest, digest, `file://${src}`], { stderr: 'pipe' })

  const bad = run(join(dir, 'bad.bin'), '0'.repeat(64))
  expect(bad.exitCode).not.toBe(0)
  expect(existsSync(join(dir, 'bad.bin'))).toBe(false)
  expect(existsSync(join(dir, 'bad.bin.part'))).toBe(false)

  expect(run(join(dir, 'ok.bin'), sha).exitCode).toBe(0)
  expect(readFileSync(join(dir, 'ok.bin'), 'utf8')).toBe('weights')
})

test('shipped weight downloads pin a revision', () => {
  for (const id of ['whisper', 'piper']) {
    expect(
      readFileSync(join(import.meta.dir, '..', 'engines', id, 'spec.toml'), 'utf8'),
    ).not.toMatch(/^obtain = .*resolve\/main\//m)
  }
})

posixTest('obtain builds a missing image first, with the command its status names', async () => {
  const root = mkdtempSync(join(TEST_ROOT, 'engines-'))
  writeEngineSpec(root, 'img', spec(''))
  writeFileSync(join(root, 'img', 'Dockerfile'), 'FROM scratch\nEXPOSE 8000\n')
  const ran: string[] = []
  const door = createDoor(
    config({ engines: [engine({ id: 'img' })] }),
    {
      enginesRoot: root,
      bunx: BUNX,
      exec: async (args) =>
        args[0] === 'image'
          ? { exitCode: 1, stdout: '', stderr: 'Error: No such image: probe:local' }
          : { exitCode: 0, stdout: '', stderr: '' },
    },
    {
      usageStateRoot: join(TEST_ROOT, 'usage'),
      obtainRunner: async (command) => {
        ran.push(command)
        return 0
      },
    },
  )
  await door.fetch(new Request('http://127.0.0.1:29200/engined/v1/engines'))
  const body = await (await door.fetch(post('img'))).text()
  expect(ran).toEqual([
    `docker build -t probe:local -f ${join(root, 'img', 'Dockerfile')} ${join(root, 'img')}`,
  ])
  expect(body).toContain('event: exit\ndata: {"exitCode":0,"steps":1}')
})

/** Reads `res`'s SSE events in order, calling `seen` with each; resolves once the stream closes. */
async function readEvents(
  res: Response,
  seen: (event: string, data: Record<string, unknown>) => void,
): Promise<void> {
  const decoder = new TextDecoder()
  let pending = ''
  for await (const chunk of res.body as ReadableStream<Uint8Array>) {
    pending += decoder.decode(chunk, { stream: true })
    const blocks = pending.split('\n\n')
    pending = blocks.pop() ?? ''
    for (const block of blocks) {
      const event = /^event: (.+)$/m.exec(block)?.[1]
      const data = /^data: (.+)$/m.exec(block)?.[1]
      if (event !== undefined && data !== undefined) {
        seen(event, JSON.parse(data))
      }
    }
  }
}

posixTest('a progress meter redrawn with \\r arrives as separate lines', async () => {
  const lines: unknown[] = []
  await readEvents(
    obtainStream(
      [{ path: '', obtain: "printf '10%%\\r55%%\\r100%%\\n'" }],
      [],
      new AbortController().signal,
    ),
    (event, data) => {
      if (event === 'line') {
        lines.push(data.line)
      }
    },
  )
  expect(lines).toEqual(['10%', '55%', '100%'])
})

posixTest(
  'a client that disconnects ends the whole command, children included',
  async () => {
    const abort = new AbortController()
    const events: string[] = []
    // The background sleep holds the output pipe: killing only sh would leave the stream open for a minute.
    const res = obtainStream(
      [{ path: '', obtain: 'sleep 60 & echo started; wait' }],
      [],
      abort.signal,
    )
    await readEvents(res, (event, data) => {
      events.push(event)
      if (data.line === 'started') {
        abort.abort()
      }
    })
    expect(events.at(-1)).toBe('exit')
  },
  20_000,
)
