/**
 * The `agent.v1.AgentService/Run` stream: one open h2 stream per turn, the model on one side and
 * cursor-agent's tool executor on the other. A second listener, not a door route: the RPC is
 * bidirectional and needs HTTP/2, which the cleartext door does not speak. It serves h2c with
 * prior knowledge (no ALPN: a cleartext server cannot tell HTTP/1.1 from h2 on one port).
 */

import http2, { type ServerHttp2Stream } from 'node:http2'
import net from 'node:net'
import process from 'node:process'
import { framer } from './connectFramer.ts'
import { execOutcome, execRequest, toolCallMessage } from './cursorExec.ts'
import {
  bytesField,
  decode,
  endOfStream,
  envelope,
  fieldBytes,
  fieldString,
  intField,
  message,
  stringField,
} from './cursorProto.ts'
import { FatalError } from './errors/fatal.ts'
import { isAllowedHost } from './hostCheck.ts'
import { CONTENT_TYPE, STATUS_FORBIDDEN, STATUS_NOT_FOUND, STATUS_OK } from './http.ts'
import { errMessage, parseRecord } from './records.ts'

const RUN_PATH = '/agent.v1.AgentService/Run'
const CONNECT_STREAM_TYPE = 'application/connect+proto'
const EXEC_CLIENT_FIELD = 2
const INTERACTION_UPDATE = 1
const TEXT_DELTA = 1
const TURN_ENDED = 14
const HEARTBEAT = 13
const THINKING_DELTA = 4
const THINKING_COMPLETED = 5
const TOOL_CALL_STARTED = 2
const TOOL_CALL_COMPLETED = 3
const PARTIAL_TOOL_CALL = 7
const MESSAGE_STARTED_AT_MS = 25

const TOOL_CALL_ID_FIELD = 1
const TOOL_CALL_BODY_FIELD = 2
const TOOL_CALL_MODEL_ID_FIELD = 3
const PARTIAL_ARGS_DELTA_FIELD = 3
const PARTIAL_MODEL_ID_FIELD = 4
const TURN_USAGE_INPUT = 1
const TURN_USAGE_OUTPUT = 2
const TURN_USAGE_CACHE_READ = 3

/** A local model can think for minutes and the client drops a quiet stream; heartbeats hold it open without pretending to be output. */
const HEARTBEAT_MS = 5000

/** One frame per token delta floods the stream and HTTP/2 flow control eventually drops the session; deltas coalesce into this window. */
const COALESCE_MS = 60

/** Stops a runaway model without cutting off real work: a multi-file build runs dozens of rounds, and hitting the ceiling abandons uncommitted work. */
const MAX_TOOL_ROUNDS = 150

/** Rounds left when the model is told to wrap up, so it can still commit. */
const WRAP_UP_MARGIN = 8

/** Consecutive completion failures before the turn gives up. */
const MAX_COMPLETION_FAILURES = 2

/** Tool output goes into the history verbatim, so one `cat` of a large file can push the next request past the route's context (the engine answers 500 naming no cause). Truncating the middle keeps the head and tail. */
const MAX_TOOL_CHARS = 8000

function clamp(text: string): string {
  if (text.length <= MAX_TOOL_CHARS) {
    return text
  }
  const half = Math.floor(MAX_TOOL_CHARS / 2)
  const dropped = text.length - MAX_TOOL_CHARS
  return `${text.slice(0, half)}\n... [${dropped} characters elided] ...\n${text.slice(-half)}`
}

export interface AgentDeps {
  /** Asks the local chat route for the next step, tools included; text and reasoning arrive via callbacks, the reply carries tool calls and usage. */
  complete: (messages: ChatMessage[], on: StreamSink) => Promise<ChatReply>
  /** Extra `Host` names accepted, read per stream so a config reload applies. */
  allowedHosts?: () => readonly string[]
  /** Bind failures (EADDRINUSE) are fatal: a listener that printed and kept running would leave the daemon up with no Run stream. */
  onBindError?: (detail: string) => void
}

export interface StreamSink {
  text: (chunk: string) => void
  thinking: (chunk: string) => void
  toolArgs: (callId: string, chunk: string) => void
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool'
  content: string
  tool_call_id?: string
  tool_calls?: ToolCallOut[]
}

interface ToolCallOut {
  id: string
  type: 'function'
  function: { name: string; arguments: string }
}

export interface ChatReply {
  text: string
  toolCalls: ToolCallOut[]
  usage?: TurnUsage
}

/** The turn's cost as the CLI reports it, read from `TurnEndedUpdate` only; an empty turn_ended is why a local run shows no tokens. */
interface TurnUsage {
  input: number
  output: number
  cacheRead: number
}

/** Wraps one `InteractionUpdate`; it always sets `messageStartedAtMs` like the client's constructors, or the CLI cannot place the frame on its timeline. */
function update(field: number, payload: Uint8Array): Uint8Array {
  return bytesField(
    INTERACTION_UPDATE,
    message(bytesField(field, payload), intField(MESSAGE_STARTED_AT_MS, Date.now())),
  )
}

function textDelta(text: string): Uint8Array {
  return update(TEXT_DELTA, message(stringField(1, text)))
}

function thinkingDelta(text: string): Uint8Array {
  return update(THINKING_DELTA, message(stringField(1, text)))
}

function thinkingCompleted(ms: number): Uint8Array {
  return update(THINKING_COMPLETED, message(intField(1, ms)))
}

/** `ToolCallStartedUpdate`/`ToolCallCompletedUpdate{1 call_id, 2 tool_call, 3 model_call_id}`. */
function toolCallFrame(field: number, callId: string, call: Uint8Array): Uint8Array {
  return update(
    field,
    message(
      stringField(TOOL_CALL_ID_FIELD, callId),
      bytesField(TOOL_CALL_BODY_FIELD, call),
      stringField(TOOL_CALL_MODEL_ID_FIELD, callId),
    ),
  )
}

/** `PartialToolCallUpdate{1 call_id, 2 tool_call, 3 args_text_delta, 4 model_call_id}`: arguments as the model writes them, so a tool call renders while composed. */
function partialToolCall(callId: string, argsDelta: string): Uint8Array {
  return update(
    PARTIAL_TOOL_CALL,
    message(
      stringField(TOOL_CALL_ID_FIELD, callId),
      stringField(PARTIAL_ARGS_DELTA_FIELD, argsDelta),
      stringField(PARTIAL_MODEL_ID_FIELD, callId),
    ),
  )
}

function heartbeat(): Uint8Array {
  return update(HEARTBEAT, new Uint8Array())
}

function turnEnded(usage: TurnUsage): Uint8Array {
  return bytesField(
    INTERACTION_UPDATE,
    message(
      bytesField(
        TURN_ENDED,
        message(
          intField(TURN_USAGE_INPUT, usage.input),
          intField(TURN_USAGE_OUTPUT, usage.output),
          intField(TURN_USAGE_CACHE_READ, usage.cacheRead),
        ),
      ),
    ),
  )
}

/** The user's turn, three single-field wrappers deep in the conversation-action message; walked rather than matched on bytes since a long prompt changes every length prefix. */
function userText(frame: Uint8Array): string | undefined {
  const action = fieldBytes(decode(frame), 1)
  if (action === undefined) {
    return undefined
  }
  let cursor = fieldBytes(decode(action), 2)
  for (let depth = 0; depth < 2 && cursor !== undefined; depth += 1) {
    cursor = fieldBytes(decode(cursor), 1)
  }
  return cursor === undefined ? undefined : fieldString(decode(cursor), 1)
}

/** One turn: whenever the model calls a tool the request goes to the CLI and the answer returns on the same stream before the model is asked again. */
interface Turn {
  deps: AgentDeps
  send: (frame: Uint8Array) => void
  awaitExec: () => Promise<Uint8Array>
  total: TurnUsage
}

/** Collects deltas and emits them on a short timer: tens of frames, not tens of thousands. */
function coalescer(emit: (text: string) => void): {
  push: (chunk: string) => void
  flush: () => void
} {
  let pending = ''
  let timer: ReturnType<typeof setTimeout> | undefined
  const flush = () => {
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
    }
    if (pending.length > 0) {
      const out = pending
      pending = ''
      emit(out)
    }
  }
  return {
    push: (chunk: string) => {
      pending += chunk
      timer ??= setTimeout(flush, COALESCE_MS)
    },
    flush,
  }
}

/** Execute one round's tool calls through the CLI, in order, and record each outcome in the history. */
async function runToolCalls(
  turn: Turn,
  round: number,
  calls: ChatReply['toolCalls'],
  history: ChatMessage[],
): Promise<void> {
  const { send, awaitExec } = turn
  for (const call of calls) {
    const { name } = call.function
    const args = parseRecord(call.function.arguments) ?? {}
    const request = execRequest(round + 1, call.id, name, args)
    if (request === undefined) {
      history.push({
        role: 'tool',
        tool_call_id: call.id,
        content: `unknown tool ${name}`,
      })
      continue
    }
    // The CLI renders from ToolCall frames and executes from the exec message; sending only the latter runs the tool invisibly.
    const rendered = toolCallMessage(name, args, call.id)
    if (rendered !== undefined) {
      send(envelope(toolCallFrame(TOOL_CALL_STARTED, call.id, rendered)))
    }
    send(envelope(request))
    const outcome = execOutcome(await awaitExec())
    if (rendered !== undefined) {
      send(envelope(toolCallFrame(TOOL_CALL_COMPLETED, call.id, rendered)))
    }
    history.push({ role: 'tool', tool_call_id: call.id, content: clamp(outcome.text) })
  }
}

async function runTurn(turn: Turn, prompt: string): Promise<void> {
  const { deps, send, total } = turn
  const history: ChatMessage[] = [
    {
      role: 'system',
      content:
        'You are working in a real repository through tools. Use them to inspect and change files. Answer briefly when finished.',
    },
    { role: 'user', content: prompt },
  ]
  let failures = 0
  for (let round = 0; round < MAX_TOOL_ROUNDS; round += 1) {
    const left = MAX_TOOL_ROUNDS - round
    if (left === WRAP_UP_MARGIN) {
      history.push({
        role: 'user',
        content: `You have ${WRAP_UP_MARGIN} tool calls left in this turn. Finish what you are doing, commit your work, and give your final answer now.`,
      })
    }
    const beat = setInterval(() => send(envelope(heartbeat())), HEARTBEAT_MS)
    const startedAt = Date.now()
    let thought = false
    let streamed = false
    const textOut = coalescer((chunk) => send(envelope(textDelta(chunk))))
    const thinkOut = coalescer((chunk) => send(envelope(thinkingDelta(chunk))))
    let reply: ChatReply
    try {
      reply = await deps.complete(history, {
        text: (chunk) => {
          if (chunk.length === 0) {
            return
          }
          if (thought) {
            thinkOut.flush()
            send(envelope(thinkingCompleted(Date.now() - startedAt)))
            thought = false
          }
          streamed = true
          textOut.push(chunk)
        },
        thinking: (chunk) => {
          if (chunk.length === 0) {
            return
          }
          thought = true
          thinkOut.push(chunk)
        },
        toolArgs: (callId, chunk) => {
          if (chunk.length > 0) {
            send(envelope(partialToolCall(callId, chunk)))
          }
        },
      })
    } catch (err) {
      // One bad completion (a timeout, a dropped engine) should cost a round, not the turn's uncommitted work.
      clearInterval(beat)
      const detail = errMessage(err)
      if (failures >= MAX_COMPLETION_FAILURES) {
        send(envelope(textDelta(`engined: chat route failed repeatedly (${detail})`)))
        return
      }
      failures += 1
      history.push({
        role: 'user',
        content: `The previous request failed (${detail}). Retry the step, or finish and commit what you already have.`,
      })
      continue
    } finally {
      clearInterval(beat)
      textOut.flush()
      thinkOut.flush()
    }
    if (thought) {
      send(envelope(thinkingCompleted(Date.now() - startedAt)))
    }
    if (reply.usage !== undefined) {
      total.input += reply.usage.input
      total.output += reply.usage.output
      total.cacheRead += reply.usage.cacheRead
    }
    // Fall back to the whole answer only when nothing streamed, or the turn prints twice.
    if (!streamed && reply.text.length > 0) {
      send(envelope(textDelta(reply.text)))
    }
    if (reply.toolCalls.length === 0) {
      return
    }
    history.push({ role: 'assistant', content: reply.text, tool_calls: reply.toolCalls })
    await runToolCalls(turn, round, reply.toolCalls, history)
  }
  // Reaching the ceiling is a real outcome; silence leaves the CLI showing a turn that simply stopped.
  send(envelope(textDelta('engined: tool-call budget for this turn is exhausted.')))
}

/** True when something already accepts connections on 127.0.0.1:port, where the CLI dials. Windows binds without SO_EXCLUSIVEADDRUSE, so a wildcard bind succeeds beside a loopback listener and the more specific socket takes the traffic. */
export function loopbackHeld(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port })
    socket.once('connect', () => {
      socket.destroy()
      resolve(true)
    })
    socket.once('error', () => resolve(false))
  })
}

export interface CursorAgentServer {
  stop: () => void
  port: number
  /** Resolves once the socket accepts connections; the Windows bind waits on a loopback probe first. */
  listening: Promise<void>
}

/** Serves the Run stream; the caller's `complete` owns how the route is dialled and which tools it offers. */
export function serveCursorAgent(port: number, deps: AgentDeps): CursorAgentServer {
  const server = http2.createServer()
  server.on('stream', async (stream: ServerHttp2Stream, headers) => {
    // Same rule as main.ts's checkOrigin: a browser page carries an Origin or a Sec-Fetch-Site other than `none`; the Cursor CLI sends neither.
    const site = headers['sec-fetch-site']
    if (headers.origin !== undefined || (site !== undefined && site !== 'none')) {
      stream.respond({ ':status': STATUS_FORBIDDEN })
      stream.end()
      return
    }
    const authority = headers[':authority'] ?? headers.host
    if (!(await isAllowedHost(authority, deps.allowedHosts?.() ?? []))) {
      stream.respond({ ':status': STATUS_FORBIDDEN })
      stream.end()
      return
    }
    if (headers[':path'] !== RUN_PATH) {
      stream.respond({ ':status': STATUS_NOT_FOUND })
      stream.end()
      return
    }
    stream.respond({ ':status': STATUS_OK, [CONTENT_TYPE]: CONNECT_STREAM_TYPE })

    let started = false
    let deliverExec: ((payload: Uint8Array) => void) | undefined
    const awaitExec = () =>
      new Promise<Uint8Array>((resolve) => {
        deliverExec = resolve
      })

    const onFrame = (payload: Uint8Array) => {
      const execClient = fieldBytes(decode(payload), EXEC_CLIENT_FIELD)
      if (execClient !== undefined && deliverExec !== undefined) {
        const deliver = deliverExec
        deliverExec = undefined
        deliver(execClient)
        return
      }
      if (started) {
        return
      }
      const prompt = userText(payload)
      if (prompt === undefined) {
        return
      }
      started = true
      const total: TurnUsage = { input: 0, output: 0, cacheRead: 0 }
      runTurn({ deps, send: (frame) => stream.write(Buffer.from(frame)), awaitExec, total }, prompt)
        .catch((err: unknown) => {
          const detail = errMessage(err)
          stream.write(Buffer.from(envelope(textDelta(`engined: ${detail}`))))
        })
        .finally(() => {
          stream.write(Buffer.from(envelope(turnEnded(total))))
          stream.end(Buffer.from(endOfStream()))
        })
    }

    stream.on('data', framer(onFrame))
    // Swallowing this hides the one event that explains a dead turn.
    stream.on('error', (err: Error) => {
      process.stderr.write(`cursor stream error: ${err.message}\n`)
    })
  })
  const failBind = (err: Error): void => {
    const detail = errMessage(err)
    if (deps.onBindError !== undefined) {
      deps.onBindError(detail)
      return
    }
    process.stderr.write(`port ${port} already in use: ${detail}\n`)
    process.exit(FatalError.EXIT_CODE)
  }
  server.on('error', failBind)
  const listening = new Promise<void>((resolve) => server.once('listening', resolve))
  if (process.platform === 'win32') {
    loopbackHeld(port).then((held) => {
      if (held) {
        failBind(new Error(`listen EADDRINUSE: address already in use 127.0.0.1:${port}`))
        return
      }
      server.listen(port)
    }, failBind)
  } else {
    server.listen(port)
  }
  return { stop: () => server.close(), port, listening }
}
