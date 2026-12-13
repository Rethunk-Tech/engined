/** The llama router's side of the wire: its requests to llama-server, the residency faults read from a failed answer, and the pipe a streamed answer reaches its caller through. */

import {
  CONTENT_TYPE,
  discardBody,
  ENGINE_ERROR_CHARS,
  type HttpClient,
  JSON_CONTENT_TYPE,
  STATUS_BAD_REQUEST,
  STATUS_INTERNAL_SERVER_ERROR,
} from './http.ts'
import { isRecord, MS_PER_SECOND, parseRecord, pollUntil } from './records.ts'

/** The message bodies llama-server sends (statuses are the registry's in `http.ts`). This one is its answer once its residency disagrees with this router's. */
const MODEL_NOT_LOADED_MESSAGE = 'model is not loaded'
/** The router proxying to a child it has already begun stopping: accepted the unload, has not finished it. */
const PROXY_UNREACHABLE_MESSAGE = 'Could not establish connection'

/** Not an upstream status like the group above: the bytes this door writes while a cold swap is still waiting. */
const WARMING_COMMENT = new TextEncoder().encode(': warming\n\n')

/** One entry of llama-server's `GET /v1/models`, in the only shape this router reads. */
interface ListedModel {
  id: string
  status?: { value?: string }
}

/**
 * The consumer-driven half of `fetchStreamed`: chunks piped from the open upstream reader, with
 * `release` called on whichever terminus arrives (drain, error, cancel, stall). A stall is a
 * chunk left unread for `stallSeconds`: a client that holds the socket but stops reading hits no
 * other terminus, and the door has no idle timeout, so its lease would be held forever.
 */
export function pipeUpstream(
  reader: ReadableStreamDefaultReader<Uint8Array> | undefined,
  emitWarming: boolean,
  release: () => void,
  stallSeconds: number,
): ReadableStream<Uint8Array> {
  let stall: ReturnType<typeof setTimeout> | undefined
  const settle = () => {
    clearTimeout(stall)
    release()
  }
  const push = (controller: ReadableStreamDefaultController<Uint8Array>, chunk: Uint8Array) => {
    controller.enqueue(chunk)
    // A full queue is a chunk the client has not taken; a read clears this in `pull`.
    if ((controller.desiredSize ?? 0) <= 0) {
      stall = setTimeout(() => {
        const err = new Error(`client stalled: read nothing for ${stallSeconds}s`)
        controller.error(err)
        settle()
        reader?.cancel(err).catch(() => undefined)
      }, stallSeconds * MS_PER_SECOND)
    }
  }
  return new ReadableStream<Uint8Array>({
    start: (controller) => {
      if (emitWarming) {
        push(controller, WARMING_COMMENT)
      }
      if (!reader) {
        controller.close()
        settle()
      }
    },
    pull: async (controller) => {
      clearTimeout(stall)
      if (!reader) {
        return
      }
      try {
        const { done, value } = await reader.read()
        if (done) {
          controller.close()
          settle()
          return
        }
        push(controller, value)
      } catch (err) {
        controller.error(err instanceof Error ? err : new Error(String(err)))
        settle()
      }
    },
    cancel: (reason) => {
      settle()
      // Cancelling this stream alone leaves the upstream connection open until GC; cancel the reader too.
      reader?.cancel(reason).catch(() => undefined)
    },
  })
}

export interface LlamaUpstreamOptions {
  engineId: string
  lifecycle: {
    getStatus: (engineId: string) => { private_url: string | null }
    reconcile: (engineId: string) => Promise<{ state: string }>
  }
  httpClient: HttpClient
  readyTimeoutS: number
  pollIntervalMs: number
  /** The router's own start, shared with every caller in flight; a fetch that finds the container gone restarts through it. */
  ensureStarted: () => Promise<void>
}

export class LlamaUpstream {
  private readonly engineId: string
  private readonly lifecycle: LlamaUpstreamOptions['lifecycle']
  private readonly httpClient: HttpClient
  private readonly readyTimeoutS: number
  private readonly pollIntervalMs: number
  private readonly ensureStarted: () => Promise<void>

  constructor(opts: LlamaUpstreamOptions) {
    this.engineId = opts.engineId
    this.lifecycle = opts.lifecycle
    this.httpClient = opts.httpClient
    this.readyTimeoutS = opts.readyTimeoutS
    this.pollIntervalMs = opts.pollIntervalMs
    this.ensureStarted = opts.ensureStarted
  }

  /** `private_url` from `getStatus` carries no scheme -- `docker.ts`'s own readiness poll prepends one too. */
  private baseUrl(): string {
    const url = this.lifecycle.getStatus(this.engineId).private_url
    if (url === null) {
      throw new Error(`${this.engineId}: no private_url; container is not running`)
    }
    return `http://${url}`
  }

  /** A refused unload must not be ridden past: loading the incoming GGUF beside the ~25 GB one the child still holds would record the newcomer as resident either way. Throwing fails only the swap's request. */
  async unload(modelId: string): Promise<void> {
    const res = await this.fetchOnce('/models/unload', {
      method: 'POST',
      headers: { [CONTENT_TYPE]: JSON_CONTENT_TYPE },
      body: JSON.stringify({ model: modelId }),
    })
    if (!res.ok) {
      throw new Error(
        `${modelId}: unload failed: ${res.status} ${(await res.text()).slice(0, ENGINE_ERROR_CHARS)}`,
      )
    }
    await discardBody(res)
  }

  /**
   * `/models/load` is asynchronous, and its response is not the ready signal. It never returns
   * `{"status":"loaded"}`: a not-yet-resident model answers `{"success":true}` and an
   * already-resident one 400s "model is already running", which fired while the child was still
   * loading and a proxied request 503'd. The real signal is `GET /v1/models`'s
   * `data[].status.value` reaching `loaded`. Bounded by `readyTimeoutS`; a load that never gets
   * there throws, so the lease rejects instead of wedging the role's pump.
   */
  async loadAndWait(modelId: string): Promise<void> {
    const deadline = Date.now() + this.readyTimeoutS * MS_PER_SECOND
    const triggerRes = await this.fetchOnce('/models/load', {
      method: 'POST',
      headers: { [CONTENT_TYPE]: JSON_CONTENT_TYPE },
      body: JSON.stringify({ model: modelId }),
    })
    if (triggerRes.status === STATUS_BAD_REQUEST) {
      const text = await triggerRes.text()
      const error = parseRecord(text)?.error
      const message = isRecord(error) && typeof error.message === 'string' ? error.message : text
      if (message !== 'model is already running') {
        throw new Error(`${modelId}: load failed: ${message.slice(0, ENGINE_ERROR_CHARS) || '400'}`)
      }
      // Already running by another caller's race: confirm readiness via /v1/models rather than trust this 400.
    } else if (triggerRes.ok) {
      await discardBody(triggerRes)
    } else {
      throw new Error(
        `${modelId}: load failed: ${triggerRes.status} ${(await triggerRes.text()).slice(0, ENGINE_ERROR_CHARS)}`,
      )
    }
    const resident = await pollUntil(
      async () => (await this.modelStatus(modelId)) === 'loaded',
      deadline,
      this.pollIntervalMs,
    )
    if (!resident) {
      throw new Error(
        `${modelId}: did not become resident within readyTimeoutS=${this.readyTimeoutS}s`,
      )
    }
  }

  /** The engine's own view of what it holds. Both callers below read it fresh; neither caches. */
  async listedModels(): Promise<ListedModel[]> {
    const res = await this.fetchOnce('/v1/models', { method: 'GET' })
    const body = (await res.json()) as { data?: ListedModel[] }
    return body.data ?? []
  }

  /** One model's readiness field: `unloaded | loading | loaded`, from `GET /v1/models`. */
  private async modelStatus(modelId: string): Promise<string | undefined> {
    const listed = await this.listedModels()
    return listed.find((m) => m.id === modelId)?.status?.value
  }

  /**
   * A container killed from outside engined leaves `state: running` and a dead `private_url`;
   * nothing else asks docker about an `openai-http` engine between starts, so the router would
   * proxy to a dead port until restart. Reconciling costs a `docker inspect` only after a request
   * failed, and docker decides: a genuine upstream error against a live container rethrows.
   * The retry re-sends `init`, so callers must build it with a string body; a consumed stream
   * cannot be retried.
   */
  async fetchOnce(path: string, init: RequestInit): Promise<Response> {
    try {
      return await this.httpClient(`${this.baseUrl()}${path}`, init)
    } catch (err) {
      // A cancelled request is the door's own timeout expiring, not a vanished container; retrying would outlive the budget and turn a 503 into a late 200.
      if (init.signal?.aborted === true) {
        throw err
      }
      const reconciled = await this.lifecycle.reconcile(this.engineId)
      if (reconciled.state === 'running') {
        throw err
      }
      await this.ensureStarted()
      return await this.httpClient(`${this.baseUrl()}${path}`, init)
    }
  }

  /**
   * `activeModelId` records what this router commanded, not what the engine holds; they diverge
   * when anything unloads behind it (`/models/unload`, a router-side eviction). The lease layer
   * then skips the swap and proxies to a child answering 400 "model is not loaded" forever. So the
   * 400 triggers reconciliation, as a transport failure does in `fetchOnce`, paying only after a
   * failure and re-sending `init` (string body only). `loadAndWait` is the whole repair: the
   * belief about WHICH model belongs is right, so nothing is unloaded first, and its `/v1/models`
   * poll makes the retry wait for real readiness.
   */
  async fetch(path: string, init: RequestInit, modelId?: string): Promise<Response> {
    const res = await this.fetchOnce(path, init)
    if (modelId === undefined) {
      return res
    }
    const fault = await this.residencyFault(res)
    if (fault === 'none') {
      return res
    }
    // An unreachable child is one the router still advertises as loaded, so reloading first is a no-op; wait for the router to drop the instance.
    if (fault === 'unreachable') {
      await this.awaitInstanceGone(modelId)
    }
    await this.loadAndWait(modelId)
    return await this.fetchOnce(path, init)
  }

  /** Both faults mean "the child that should serve this is not there", reached only after a failure. Kept apart because they need different repairs and neither may widen to "retry any 5xx". Reads a clone so the caller keeps an unconsumed body. */
  private async residencyFault(res: Response): Promise<'none' | 'not-loaded' | 'unreachable'> {
    if (res.ok) {
      return 'none'
    }
    let body: string
    try {
      body = await res.clone().text()
    } catch {
      return 'none'
    }
    // The router writes this one as plain text, not as its JSON error shape.
    if (res.status === STATUS_INTERNAL_SERVER_ERROR && body.includes(PROXY_UNREACHABLE_MESSAGE)) {
      return 'unreachable'
    }
    const error = parseRecord(body)?.error
    return isRecord(error) && error.message === MODEL_NOT_LOADED_MESSAGE ? 'not-loaded' : 'none'
  }

  /** Bounded by `readyTimeoutS`. Giving up returns rather than throws: the reload and its poll are better placed to fail with a real reason. */
  private async awaitInstanceGone(modelId: string): Promise<void> {
    await pollUntil(
      async () => (await this.modelStatus(modelId)) !== 'loaded',
      Date.now() + this.readyTimeoutS * MS_PER_SECOND,
      this.pollIntervalMs,
    )
  }
}
