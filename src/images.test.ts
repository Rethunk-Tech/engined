/**
 * `POST /openai/v1/images/generations`: the OpenAI-shaped image verb over a
 * comfy engine. The container is a stand-in dependency, injected through
 * `comfyHttpClient` exactly as the mediated proxy's own suite does — nothing
 * here reaches a real ComfyUI.
 */
import { afterAll, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { buildComfySpec } from './comfy.ts'
import { redirectStateHome } from './enginesFixtures.ts'
import type { HttpClient } from './http.ts'
import { fillWorkflow } from './images.ts'
import { createDoor } from './main.ts'
import { loadSpec } from './spec.ts'
import {
  BUNX,
  buildExec,
  collectLines,
  config,
  ENGINES_ROOT,
  engine,
  makeTestRoot,
  route,
  writeEngineSpec,
} from './test-support.ts'

const TEST_ROOT = makeTestRoot('engined-images-')
let restoreStateHome: (() => void) | undefined
afterAll(() => restoreStateHome?.())
const IMAGES_PATH = '/openai/v1/images/generations'
const EDITS_PATH = '/openai/v1/images/edits'
const COMFY_CONTAINER_PORT = 8188

const COMFY_SPEC = `
kind = "comfy"
upstream = "self"
image = "engined/fakecomfy:local"
obtain = "build"
serves = ["/openai/v1/images/generations", "/openai/v1/images/edits"]
command = []
images_workflow = "{spec_dir}/text-to-image.json"
images_edit_workflow = "{spec_dir}/image-to-image.json"

[ready]
path = "/queue"
status = 200
`

/**
 * A `${name}` placeholder, built rather than written: a workflow graph carries
 * comfy's substitution syntax, not TypeScript's, and only `fillWorkflow`
 * expands it.
 */
const ph = (name: string) => `$\{${name}}`

/** A miniature graph with one of every placeholder kind the real one uses. */
const WORKFLOW = {
  _comment: ['prose comfy would reject as a node'],
  '1': { class_type: 'UNETLoader', inputs: { unet_name: ph('unet') } },
  '2': { class_type: 'CLIPTextEncode', inputs: { text: ph('prompt'), clip: ['1', 0] } },
  '3': {
    class_type: 'EmptySD3LatentImage',
    inputs: { width: ph('width'), height: ph('height'), batch_size: ph('batch') },
  },
  '4': {
    class_type: 'KSampler',
    inputs: {
      latent_image: ['3', 0],
      seed: ph('seed'),
      steps: ph('steps'),
      cfg: ph('cfg'),
      sampler_name: ph('sampler'),
      scheduler: ph('scheduler'),
    },
  },
  '5': { class_type: 'SaveImage', inputs: { images: ['4', 0], filename_prefix: 'engined_images' } },
}

/** The edit graph's own shape: a loaded image encoded into the starting latent, and a denoise the sampler reads. */
const EDIT_WORKFLOW = {
  '1': { class_type: 'UNETLoader', inputs: { unet_name: ph('unet') } },
  '2': { class_type: 'CLIPTextEncode', inputs: { text: ph('prompt'), clip: ['1', 0] } },
  '6': { class_type: 'LoadImage', inputs: { image: ph('image') } },
  '7': { class_type: 'VAEEncode', inputs: { pixels: ['6', 0] } },
  '8': {
    class_type: 'KSampler',
    inputs: {
      latent_image: ['7', 0],
      seed: ph('seed'),
      steps: ph('steps'),
      cfg: ph('cfg'),
      sampler_name: ph('sampler'),
      scheduler: ph('scheduler'),
      denoise: ph('denoise'),
    },
  },
  '5': { class_type: 'SaveImage', inputs: { images: ['8', 0], filename_prefix: 'engined_edits' } },
}

const CHECKPOINTS = {
  unet: 'Chroma1-HD.safetensors',
  clip: 't5xxl_fp16.safetensors',
  clip_type: 'chroma',
  vae: 'ae.safetensors',
}

/** A one-pixel PNG, so the base64 in the answer is real bytes the door actually fetched. */
const PIXEL = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3])

async function imagesDoor(
  comfyHttpClient: HttpClient,
  routeArgs: Record<string, unknown> = CHECKPOINTS,
  opts: { write?: (line: string) => void; chatTimeoutSeconds?: number; port?: number } = {},
) {
  restoreStateHome?.()
  restoreStateHome = redirectStateHome(TEST_ROOT)
  const root = mkdtempSync(join(TEST_ROOT, 'door-'))
  writeEngineSpec(root, 'comfy', COMFY_SPEC)
  mkdirSync(join(root, 'comfy'), { recursive: true })
  writeFileSync(join(root, 'comfy', 'text-to-image.json'), JSON.stringify(WORKFLOW))
  writeFileSync(join(root, 'comfy', 'image-to-image.json'), JSON.stringify(EDIT_WORKFLOW))
  const cfg = config({
    engines: [engine({ id: 'comfy', models_dir: '/data/comfy', idle_stop_seconds: 9999 })],
    routes: [route({ engine: 'comfy', model: undefined, upstream: 'local', args: routeArgs })],
    ...(opts.chatTimeoutSeconds === undefined
      ? {}
      : { chat_timeout_seconds: opts.chatTimeoutSeconds }),
  })
  const door = createDoor(
    cfg,
    {
      enginesRoot: root,
      bunx: BUNX,
      exec: buildExec({ port: opts.port ?? 41_100, containerPort: COMFY_CONTAINER_PORT }),
      probe: () => Promise.resolve({ status: 200 }),
    },
    { comfyHttpClient, write: opts.write, comfyDrainPollMs: 5, imageHistoryPollMs: 5 },
  )
  await door.registry.start('comfy')
  return door
}

/** A container that renders instantly: idle queue, one prompt id, a finished history, and a pixel for /view. */
function rendersInstantly(submitted: string[] = [], uploads: FormData[] = []) {
  const client: HttpClient = (url, init) => {
    const target = String(url)
    if (target.includes('/upload/image')) {
      const form = init?.body as FormData
      uploads.push(form)
      const uploaded = form.get('image')
      const name = uploaded instanceof File ? uploaded.name : 'uploaded'
      return Promise.resolve(Response.json({ name, subfolder: '', type: 'input' }))
    }
    if (target.includes('/queue') && init?.method !== 'POST') {
      return Promise.resolve(Response.json({ queue_running: [], queue_pending: [] }))
    }
    if (target.includes('/prompt')) {
      submitted.push(String(init?.body ?? ''))
      return Promise.resolve(Response.json({ prompt_id: `job-${submitted.length}` }))
    }
    if (target.includes('/history/')) {
      const id = target.split('/history/')[1] as string
      return Promise.resolve(
        Response.json({ [id]: { outputs: { '5': { images: [{ filename: `${id}.png` }] } } } }),
      )
    }
    return Promise.resolve(new Response(PIXEL, { headers: { 'content-type': 'image/png' } }))
  }
  return client
}

function generate(
  door: Awaited<ReturnType<typeof imagesDoor>>,
  body: Record<string, unknown>,
  headers: Record<string, string> = {},
) {
  return door.fetch(
    new Request(`http://engined${IMAGES_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    }),
  )
}

/** What a 200 image reply carries: its status, image count and first image. */
async function pixelBodyOf(res: Response) {
  const body = (await res.json()) as { created: number; data: { b64_json: string }[] }
  return {
    body,
    seen: { status: res.status, count: body.data.length, first: body.data[0]?.b64_json },
  }
}

/** The `seen` of a 200 reply holding `count` copies of the fixture pixel. */
function pixelReply(count: number) {
  return { status: 200, count, first: Buffer.from(PIXEL).toString('base64') }
}

describe('the graph is filled, not templated', () => {
  test('a placeholder keeps the type of what replaces it, and prose is not sent as a node', () => {
    const filled = fillWorkflow(WORKFLOW, {
      ...CHECKPOINTS,
      prompt: 'a red cube',
      width: 512,
      height: 768,
      batch: 1,
      seed: 7,
      steps: 20,
      cfg: 4.0,
      sampler: 'euler',
      scheduler: 'simple',
      // A node id that is absent is `undefined`, not a node: these graphs are
      // parsed data, so every lookup below is a lookup that can miss.
    }) as Record<string, { inputs: Record<string, unknown> } | undefined>

    // A number substituted into JSON as a string is the whole reason this
    // walks the parsed object instead of the text: comfy rejects "512".
    expect(filled['3']?.inputs.width).toBe(512)
    expect(filled['3']?.inputs.height).toBe(768)
    expect(filled['1']?.inputs.unet_name).toBe('Chroma1-HD.safetensors')
    expect(filled['2']?.inputs.text).toBe('a red cube')
    // Node wiring is a tuple of [nodeId, slot] and must survive untouched.
    expect(filled['2']?.inputs.clip).toEqual(['1', 0])
    expect(filled._comment).toBeUndefined()
  })

  test('a placeholder the door does not supply is refused, not sent', () => {
    expect(() => fillWorkflow({ a: ph('nonesuch') }, {})).toThrow('nonesuch')
  })
})

describe('POST /openai/v1/images/generations', () => {
  test('renders and answers in the OpenAI envelope, with the image the door actually fetched', async () => {
    const submitted: string[] = []
    const door = await imagesDoor(rendersInstantly(submitted))
    const res = await generate(door, {
      model: '@/comfy/local',
      prompt: 'a red cube',
      size: '512x512',
    })
    const { body, seen } = await pixelBodyOf(res)
    expect(seen).toEqual(pixelReply(1))
    expect(typeof body.created).toBe('number')

    // The prompt reached the container inside comfy's own envelope, with the
    // caller's text and size in it.
    const sent = JSON.parse(submitted[0] as string) as {
      prompt: Record<string, { inputs: Record<string, unknown> } | undefined>
    }
    expect(sent.prompt['2']?.inputs.text).toBe('a red cube')
    expect(sent.prompt['3']?.inputs.width).toBe(512)
  })

  test('a history entry that names only gifs is collected', async () => {
    const client: HttpClient = (url, init) => {
      const target = String(url)
      if (target.includes('/queue') && init?.method !== 'POST') {
        return Promise.resolve(Response.json({ queue_running: [], queue_pending: [] }))
      }
      if (target.includes('/prompt')) {
        return Promise.resolve(Response.json({ prompt_id: 'job-gif' }))
      }
      if (target.includes('/history/')) {
        return Promise.resolve(
          Response.json({
            'job-gif': { outputs: { '5': { gifs: [{ filename: 'job-gif.gif' }] } } },
          }),
        )
      }
      return Promise.resolve(new Response(PIXEL, { headers: { 'content-type': 'image/gif' } }))
    }
    const door = await imagesDoor(client)
    const res = await generate(door, { model: '@/comfy/local', prompt: 'a red cube' })
    expect((await pixelBodyOf(res)).seen).toEqual(pixelReply(1))
  })

  test('n images are n renders, each with its own seed', async () => {
    const submitted: string[] = []
    const order: string[] = []
    const inner = rendersInstantly(submitted)
    const door = await imagesDoor((url, init) => {
      const target = String(url)
      if (target.includes('/prompt')) {
        order.push('submit')
      } else if (target.includes('/history/')) {
        order.push('history')
      }
      return inner(url, init)
    })
    const res = await generate(door, { model: '@/comfy/local', prompt: 'a red cube', n: 3 })
    // Each image is collected before the next is submitted.
    expect(order.slice(0, 4)).toEqual(['submit', 'history', 'submit', 'history'])
    const body = (await res.json()) as { data: unknown[] }

    expect(res.status).toBe(200)
    expect(body.data).toHaveLength(3)
    expect(submitted).toHaveLength(3)
    // Same prompt, different seeds: three identical images would not be three
    // images.
    const seeds = submitted.map(
      (s) =>
        (JSON.parse(s) as { prompt: Record<string, { inputs: { seed?: number } } | undefined> })
          .prompt['4']?.inputs.seed,
    )
    expect(new Set(seeds).size).toBe(3)
  })

  test('an empty prompt, a bad size and an out-of-range n each name themselves', async () => {
    const door = await imagesDoor(rendersInstantly())
    const noPrompt = await generate(door, { model: '@/comfy/local' })
    const badSize = await generate(door, { model: '@/comfy/local', prompt: 'x', size: 'big' })
    const zeroSize = await generate(door, { model: '@/comfy/local', prompt: 'x', size: '00x00' })
    const hugeSize = await generate(door, {
      model: '@/comfy/local',
      prompt: 'x',
      size: '99999x99999',
    })
    const oddSize = await generate(door, { model: '@/comfy/local', prompt: 'x', size: '65x64' })
    const badN = await generate(door, { model: '@/comfy/local', prompt: 'x', n: 0 })

    expect(noPrompt.status).toBe(400)
    expect(await noPrompt.text()).toContain('prompt')
    expect(badSize.status).toBe(400)
    expect(await badSize.text()).toContain('size')
    expect(zeroSize.status).toBe(400)
    expect(hugeSize.status).toBe(400)
    expect(oddSize.status).toBe(400)
    expect(badN.status).toBe(400)
    expect(await badN.text()).toContain('n')
  })

  // The checkpoints are the one install-specific half of the render. Left out,
  // comfy would load nothing and answer with a node error naming neither the
  // config nor the missing key.
  test('a route missing its checkpoint args is refused, naming which are missing', async () => {
    const door = await imagesDoor(rendersInstantly(), { unet: 'Chroma1-HD.safetensors' })
    const res = await generate(door, { model: '@/comfy/local', prompt: 'a red cube' })
    const text = await res.text()

    expect(res.status).toBe(400)
    expect(text).toContain('clip')
    expect(text).toContain('vae')
    expect(text).not.toContain('missing unet')
  })

  test("a chain is refused: a second engine's render is a different image, not a retry", async () => {
    const door = await imagesDoor(rendersInstantly())
    const res = await door.fetch(
      new Request(`http://engined${IMAGES_PATH}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'chain-x', prompt: 'a red cube' }),
      }),
    )
    // Unknown rather than dispatched: this config declares no chain, and the
    // point is that the verb never walks one.
    expect(res.status).toBe(400)
  })
})

const SSE = 'text/event-stream'
const PREVIEW_INLINE_MAX_BYTES = 32 * 1024

interface SseEvent {
  event: string
  data: Record<string, unknown>
}

function parseSse(body: string): SseEvent[] {
  const events: SseEvent[] = []
  for (const block of body.split('\n\n')) {
    if (block.trim() === '') {
      continue
    }
    const event = block
      .split('\n')
      .find((line) => line.startsWith('event: '))
      ?.slice('event: '.length)
    const data = block
      .split('\n')
      .find((line) => line.startsWith('data: '))
      ?.slice('data: '.length)
    events.push({ event: event ?? '', data: JSON.parse(data ?? '{}') as Record<string, unknown> })
  }
  return events
}

/** Comfy's big-endian preview frame: event type, then a JPEG/PNG body or a metadata prefix. */
function previewFrame(image: Uint8Array, meta?: Record<string, unknown>): Uint8Array {
  if (meta === undefined) {
    const out = new Uint8Array(8 + image.byteLength)
    const view = new DataView(out.buffer)
    view.setUint32(0, 1, false)
    view.setUint32(4, 1, false)
    out.set(image, 8)
    return out
  }
  const metaBytes = new TextEncoder().encode(JSON.stringify(meta))
  const out = new Uint8Array(8 + metaBytes.byteLength + image.byteLength)
  const view = new DataView(out.buffer)
  view.setUint32(0, 4, false)
  view.setUint32(4, metaBytes.byteLength, false)
  out.set(metaBytes, 8)
  out.set(image, 8 + metaBytes.byteLength)
  return out
}

describe('Accept: text/event-stream', () => {
  test('progress and preview frames arrive, then the same JSON a buffered call returns', async () => {
    let received = 0
    let polls = 0
    const RealWebSocket = globalThis.WebSocket
    // History may finish only after the door has read all four frames: the
    // server sending them says nothing about the client having received them.
    globalThis.WebSocket = class extends RealWebSocket {
      constructor(...args: ConstructorParameters<typeof RealWebSocket>) {
        super(...args)
        this.addEventListener('message', () => {
          received += 1
        })
      }
    } as typeof WebSocket
    const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xd9])
    const large = new Uint8Array(PREVIEW_INLINE_MAX_BYTES + 1)
    const server = Bun.serve({
      port: 0,
      fetch(req, srv) {
        if (new URL(req.url).pathname === '/ws' && srv.upgrade(req)) {
          return
        }
        return new Response('not a socket', { status: 404 })
      },
      websocket: {
        open(ws) {
          ws.send(
            JSON.stringify({
              type: 'progress',
              data: { value: 2, max: 8, node: '4', prompt_id: 'job-1' },
            }),
          )
          ws.send(JSON.stringify({ type: 'executing', data: { node: '5', prompt_id: 'job-1' } }))
          ws.send(previewFrame(jpeg))
          ws.send(
            previewFrame(large, { node_id: '4', prompt_id: 'job-1', image_type: 'image/png' }),
          )
        },
        message() {
          // The door only reads frames this socket sends.
        },
      },
    })
    const client: HttpClient = (url, init) => {
      const target = String(url)
      if (target.includes('/history/')) {
        polls += 1
        if (received < 4 || polls < 2) {
          return Promise.resolve(Response.json({}))
        }
      }
      return rendersInstantly()(url, init)
    }
    try {
      const door = await imagesDoor(client, CHECKPOINTS, {
        port: server.port ?? 0,
        chatTimeoutSeconds: 5,
      })
      const res = await generate(
        door,
        { model: '@/comfy/local', prompt: 'a red cube' },
        { accept: SSE },
      )
      expect(res.status).toBe(200)
      expect(res.headers.get('content-type')).toBe(SSE)
      const events = parseSse(await res.text())
      expect(
        events.filter((event) => event.event === 'progress').map((event) => event.data),
      ).toEqual([
        { value: 2, max: 8, node: '4', prompt_id: 'job-1' },
        { node: '5', prompt_id: 'job-1' },
      ])
      const previews = events.filter((event) => event.event === 'preview')
      expect(previews[0]?.data).toEqual({
        format: 'jpeg',
        bytes: jpeg.byteLength,
        image: Buffer.from(jpeg).toString('base64'),
      })
      expect(previews[1]?.data).toEqual({
        format: 'png',
        bytes: large.byteLength,
        node: '4',
        prompt_id: 'job-1',
      })
      const image = events.at(-1)
      expect(image?.event).toBe('image')
      expect(image?.data).toMatchObject({
        data: [{ b64_json: Buffer.from(PIXEL).toString('base64') }],
      })
    } finally {
      globalThis.WebSocket = RealWebSocket
      server.stop(true)
    }
  })

  test('a caller that hangs up cancels the wait', async () => {
    const client: HttpClient = (url, init) => {
      if (String(url).includes('/history/')) {
        return Promise.resolve(Response.json({}))
      }
      return rendersInstantly()(url, init)
    }
    const door = await imagesDoor(client, CHECKPOINTS, { chatTimeoutSeconds: 5 })
    const ac = new AbortController()
    const pending = door.fetch(
      new Request(`http://engined${IMAGES_PATH}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: SSE },
        body: JSON.stringify({ model: '@/comfy/local', prompt: 'a red cube' }),
        signal: ac.signal,
      }),
    )
    await Bun.sleep(50)
    ac.abort()
    const res = await pending
    expect(res.headers.get('content-type')).toBe(SSE)
    const events = parseSse(await res.text())
    expect(events.some((event) => event.event === 'image')).toBe(false)
    expect(JSON.stringify(events.at(-1)?.data)).toContain('hung up')
    expect(events.at(-1)?.event).toBe('error')
  })

  test('an edit that asks for events ends on the same image object', async () => {
    const door = await imagesDoor(rendersInstantly())
    const res = await edit(door, {}, { headers: { accept: SSE } })
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe(SSE)
    const events = parseSse(await res.text())
    expect(events.at(-1)?.event).toBe('image')
    expect(events.at(-1)?.data).toMatchObject({
      data: [{ b64_json: Buffer.from(PIXEL).toString('base64') }],
    })
  })
})

// The fixture above is not the artifact that ships. It said `images_workflow`
// before its `[ready]` table and the real spec said it after, where TOML reads
// a bare key as belonging to the table above it -- so the shipped engine
// parsed as `ready.images_workflow` and the verb reported it had no graph at
// all, with every test here still green.
describe('the shipped comfy engine', () => {
  test('resolves an images_workflow that exists, and the graph names only placeholders the door fills', () => {
    const comfy = engine({ id: 'comfy', models_dir: '/unused' })
    const spec = buildComfySpec(
      comfy,
      loadSpec(comfy, { enginesRoot: join(import.meta.dir, '..', 'engines'), bunx: BUNX }),
    )
    expect(spec.images_workflow).toBeDefined()
    expect(existsSync(spec.images_workflow as string)).toBe(true)

    // Every `${name}` the shipped graph carries has to be one the door
    // supplies, or the render throws at request time instead of here.
    const graph = JSON.parse(readFileSync(spec.images_workflow as string, 'utf8')) as unknown
    const supplied = {
      unet: 'u',
      clip: 'c',
      clip_type: 't',
      vae: 'v',
      prompt: 'p',
      negative: '',
      width: 1,
      height: 1,
      batch: 1,
      seed: 1,
      steps: 1,
      cfg: 1,
      sampler: 'euler',
      scheduler: 'simple',
    }
    expect(() => fillWorkflow(graph, supplied)).not.toThrow()
  })
})

interface ProvenanceLine {
  attempts: { engine: string; ok: boolean; failure?: string }[]
  engine_used: string | null
  upstream_used: string | null
}

/** The one line the call is entitled to, parsed back out of what the door wrote. */
function lastRecord(lines: string[]): ProvenanceLine {
  return JSON.parse(lines.at(-1) as string) as ProvenanceLine
}

describe('the one line this call is entitled to', () => {
  test('a render answered is recorded as a success, naming the engine that answered', async () => {
    const { lines, write } = collectLines()
    const door = await imagesDoor(rendersInstantly(), CHECKPOINTS, {
      write,
    })
    const res = await generate(door, { model: '@/comfy/local', prompt: 'a red cube' })
    const record = lastRecord(lines)

    expect(res.status).toBe(200)
    expect(record.attempts[0]?.ok).toBe(true)
    expect(record.attempts[0]?.failure).toBeUndefined()
    expect(record.engine_used).toBe('comfy')
  })

  // journald is the whole observability surface for this verb, and a failed
  // render indistinguishable from a rendered one is no surface at all.
  test('a container that refuses the prompt is recorded as a failure, in its own words', async () => {
    const { lines, write } = collectLines()
    const refusesThePrompt: HttpClient = (url) =>
      Promise.resolve(
        String(url).includes('/prompt')
          ? Response.json({ error: 'node 4 has no input named sampler' }, { status: 400 })
          : Response.json({ queue_running: [], queue_pending: [] }),
      )
    const door = await imagesDoor(refusesThePrompt, CHECKPOINTS, {
      write,
    })
    const res = await generate(door, { model: '@/comfy/local', prompt: 'a red cube' })
    const record = lastRecord(lines)

    expect(res.status).toBe(400)
    expect(record.attempts[0]?.ok).toBe(false)
    expect(record.attempts[0]?.failure).toContain('no input named sampler')
    // Nothing answered, so nothing is named as having answered.
    expect(record.engine_used).toBeNull()
    expect(record.upstream_used).toBeNull()
  })

  test('an image comfy will not serve is a failure, not an empty success', async () => {
    const { lines, write } = collectLines()
    const rendersThenHides: HttpClient = (url, init) =>
      String(url).includes('/view')
        ? Promise.resolve(new Response('gone', { status: 404 }))
        : rendersInstantly()(url, init)
    const door = await imagesDoor(rendersThenHides, CHECKPOINTS, {
      write,
    })
    const res = await generate(door, { model: '@/comfy/local', prompt: 'a red cube' })
    const record = lastRecord(lines)

    expect(res.status).toBe(502)
    expect(record.attempts[0]?.ok).toBe(false)
    expect(record.attempts[0]?.failure).toContain('would not serve it')
  })
})

// The deadline is computed before the queue drain is waited through, so a
// budget already spent by the time the prompt is submitted must still buy one
// look at /history -- the render it asks about may have finished.
describe('collect asks before it gives up', () => {
  test('a deadline already passed is one probe, not none', async () => {
    const door = await imagesDoor(rendersInstantly(), CHECKPOINTS, { chatTimeoutSeconds: 0 })
    const res = await generate(door, { model: '@/comfy/local', prompt: 'a red cube' })
    expect((await pixelBodyOf(res)).seen).toEqual(pixelReply(1))
  })
})

/** One multipart edit request; `fields` overrides or adds to the defaults. */
function edit(
  door: Awaited<ReturnType<typeof imagesDoor>>,
  fields: Record<string, string | Blob> = {},
  { omitImage = false, headers }: { omitImage?: boolean; headers?: Record<string, string> } = {},
) {
  const form = new FormData()
  if (!omitImage) {
    form.append('image', new Blob([PIXEL], { type: 'image/png' }), 'in.png')
  }
  form.append('model', '@/comfy/local')
  form.append('prompt', 'make it blue')
  for (const [key, value] of Object.entries(fields)) {
    form.set(key, value)
  }
  return door.fetch(
    new Request(`http://engined${EDITS_PATH}`, { method: 'POST', body: form, headers }),
  )
}

describe('POST /openai/v1/images/edits', () => {
  test('uploads the image, names it in the graph, and answers in the OpenAI envelope', async () => {
    const submitted: string[] = []
    const uploads: FormData[] = []
    const door = await imagesDoor(rendersInstantly(submitted, uploads))

    const res = await edit(door, { seed: '7', denoise: '0.4' })

    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ data: [{ b64_json: expect.any(String) }] })
    // The caller's bytes went to the container's own input directory: a path
    // from the caller would name nothing a LoadImage node can reach.
    expect(uploads).toHaveLength(1)
    expect(uploads[0]?.get('overwrite')).toBeNull()
    const uploaded = uploads[0]?.get('image')
    const name = uploaded instanceof File ? uploaded.name : ''
    expect(name).not.toBe('in.png')
    expect(name.endsWith('in.png')).toBe(true)
    const graph = JSON.parse(submitted[0] as string).prompt
    // The name comfy answered with, which is the namespaced upload, not the caller's filename.
    expect(graph['6'].inputs.image).toBe(name)
    expect(graph['8'].inputs.denoise).toBe(0.4)
    expect(graph['8'].inputs.seed).toBe(7)
    expect(graph['2'].inputs.text).toBe('make it blue')
  })

  // The graph is the whole difference between the two verbs, so rendering the
  // text-to-image one here would silently ignore the image that was uploaded.
  test('renders the edit graph, not the generation one', async () => {
    const submitted: string[] = []
    const door = await imagesDoor(rendersInstantly(submitted, []))

    await edit(door)

    const graph = JSON.parse(submitted[0] as string).prompt
    expect(graph['6'].class_type).toBe('LoadImage')
    expect(graph['3']).toBeUndefined()
  })

  test('two edits get distinct upload names', async () => {
    const uploads: FormData[] = []
    const door = await imagesDoor(rendersInstantly([], uploads))

    await edit(door)
    await edit(door)

    const names = uploads.map((form) => {
      const image = form.get('image')
      return image instanceof File ? image.name : ''
    })
    expect(names).toHaveLength(2)
    expect(names[0]).not.toBe(names[1])
  })

  test('a form with no image part is refused before anything is started', async () => {
    const submitted: string[] = []
    const door = await imagesDoor(rendersInstantly(submitted, []))

    const res = await edit(door, {}, { omitImage: true })

    expect(res.status).toBe(400)
    expect(submitted).toHaveLength(0)
  })

  // 1.0 keeps none of the input, which is what /images/generations already is,
  // and 0 answers with the image it was handed.
  test.each(['0', '1.5', '-0.2'])('denoise %p is refused', async (denoise) => {
    const door = await imagesDoor(rendersInstantly())

    expect((await edit(door, { denoise })).status).toBe(400)
  })

  test('a non-numeric denoise is a 400, never a NaN sent to the sampler', async () => {
    const submitted: string[] = []
    const door = await imagesDoor(rendersInstantly(submitted, []))

    const res = await edit(door, { denoise: 'quite a lot' })

    expect(res.status).toBe(400)
    expect(submitted).toHaveLength(0)
  })

  test("an unsupplied denoise takes the door's default rather than failing the fill", async () => {
    const submitted: string[] = []
    const door = await imagesDoor(rendersInstantly(submitted, []))

    await edit(door)

    expect(JSON.parse(submitted[0] as string).prompt['8'].inputs.denoise).toBe(0.9)
  })

  test('an oversized image is 413 before the form is read', async () => {
    const submitted: string[] = []
    const door = await imagesDoor(rendersInstantly(submitted, []))

    const res = await door.fetch(
      new Request(`http://engined${EDITS_PATH}`, {
        method: 'POST',
        headers: { 'content-length': String(33_554_433) },
        body: 'x',
      }),
    )

    expect(res.status).toBe(413)
    expect(submitted).toHaveLength(0)
  })

  test('an upload comfy refuses is a 502 naming it, and no prompt is submitted', async () => {
    const submitted: string[] = []
    const client: HttpClient = (url, init) => {
      const target = String(url)
      if (target.includes('/upload/image')) {
        return Promise.resolve(new Response('no space left', { status: 507 }))
      }
      return rendersInstantly(submitted, [])(url, init)
    }
    const door = await imagesDoor(client)

    const res = await edit(door)

    expect(res.status).toBe(502)
    expect(await res.text()).toContain('no space left')
    expect(submitted).toHaveLength(0)
  })
})

/**
 * The graphs that actually ship, against the values the door actually
 * supplies. A placeholder the door does not fill throws in `fillWorkflow`,
 * which without this is only discovered by a render on a real GPU -- and a
 * graph edit is exactly the change most likely to introduce one.
 */
describe('the shipped comfy graphs', () => {
  const Shared = {
    ...CHECKPOINTS,
    prompt: 'a red cube',
    negative: '',
    seed: 7,
    steps: 20,
    cfg: 4.0,
    sampler: 'euler',
    scheduler: 'simple',
  }

  test.each([
    ['text-to-image.json', { ...Shared, width: 1024, height: 1024, batch: 1 }],
    ['image-to-image.json', { ...Shared, image: 'engined_edit_input', denoise: 0.9 }],
  ])('%s parses and every placeholder in it is one the door supplies', (file, values) => {
    const graph = JSON.parse(readFileSync(join(ENGINES_ROOT, 'comfy', file), 'utf8')) as unknown
    const filled = fillWorkflow(graph, values) as Record<string, unknown>
    expect(filled._comment).toBeUndefined()
    // Every node kept its wiring: a filled graph comfy can act on, not an
    // object that merely stopped throwing.
    expect(Object.keys(filled).length).toBeGreaterThan(0)
    for (const node of Object.values(filled)) {
      expect(node).toHaveProperty('class_type')
    }
  })
})

describe('response_format url', () => {
  test('generations answers with a Host-based URL whose GET is the rendered bytes', async () => {
    const door = await imagesDoor(rendersInstantly())
    const res = await door.fetch(
      new Request('http://127.0.0.1:29200/openai/v1/images/generations', {
        method: 'POST',
        headers: { 'content-type': 'application/json', host: '127.0.0.1:29200' },
        body: JSON.stringify({
          model: '@/comfy/local',
          prompt: 'a red cube',
          response_format: 'url',
        }),
      }),
    )
    expect(res.status).toBe(200)
    const body = (await res.json()) as { data: { url?: string; b64_json?: string }[] }
    const url = body.data[0]?.url
    expect(url).toMatch(/^http:\/\/127\.0\.0\.1:29200\/engined\/v1\/images\/[0-9a-f]{32}\.png$/)
    expect(body.data[0]?.b64_json).toBeUndefined()
    const got = await door.fetch(
      new Request(url as string, { headers: { host: '127.0.0.1:29200' } }),
    )
    expect(got.status).toBe(200)
    expect(got.headers.get('content-type')).toBe('image/png')
    expect(Buffer.from(await got.arrayBuffer())).toEqual(Buffer.from(PIXEL))
  })

  test('edits honour response_format url the same way', async () => {
    const door = await imagesDoor(rendersInstantly())
    const res = await edit(door, { response_format: 'url' })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { data: { url?: string }[] }
    expect(body.data[0]?.url).toMatch(/^http:\/\/engined\/engined\/v1\/images\/[0-9a-f]{32}\.png$/)
    const got = await door.fetch(new Request(body.data[0]?.url as string))
    expect(got.status).toBe(200)
    expect(Buffer.from(await got.arrayBuffer())).toEqual(Buffer.from(PIXEL))
  })

  test('only an https forwarded proto is honoured; a cleartext claim cannot downgrade the URL', async () => {
    const door = await imagesDoor(rendersInstantly())
    const ask = async (proto: string) => {
      const res = await door.fetch(
        new Request('https://10.0.0.5:29200/openai/v1/images/generations', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            host: '10.0.0.5:29200',
            'x-forwarded-proto': proto,
          },
          body: JSON.stringify({
            model: '@/comfy/local',
            prompt: 'a red cube',
            response_format: 'url',
          }),
        }),
      )
      const body = (await res.json()) as { data: { url?: string }[] }
      return body.data[0]?.url ?? ''
    }

    // An https request keeps its https URL whatever the header claims: a cleartext or bogus proto cannot downgrade it.
    for (const proto of ['https', 'http', 'javascript']) {
      expect(await ask(proto)).toMatch(/^https:\/\/10\.0\.0\.5:29200\/engined\/v1\/images\//)
    }
  })

  test('an unknown response_format is a 400 rather than silent b64', async () => {
    const door = await imagesDoor(rendersInstantly())
    const res = await generate(door, {
      model: '@/comfy/local',
      prompt: 'a red cube',
      response_format: 'b64',
    })
    expect(res.status).toBe(400)
    expect(await res.text()).toContain('response_format')
  })
})
