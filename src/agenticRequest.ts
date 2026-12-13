/** What an agentic hop reads off the caller's chat body: the prompt channels, the fields no agent CLI can honour, and the claude-only ones it can (`reasoning_effort`, `response_format` json_schema, image parts). */

import { messageText } from './llamaSlots.ts'
import { isRecord } from './records.ts'

const DATA_IMAGE = /^data:(image\/(?:png|jpeg|gif|webp));base64,([A-Za-z0-9+/=\s]+)$/

/** The `url` of every `image_url` part across the messages, as the caller wrote it. */
function imageUrlsOf(body: Record<string, unknown>): string[] {
  const messages = Array.isArray(body.messages) ? body.messages : []
  return messages.flatMap((m) => {
    if (!(isRecord(m) && Array.isArray(m.content))) {
      return []
    }
    return m.content.flatMap((part) => {
      if (!isRecord(part) || part.type !== 'image_url') {
        return []
      }
      const { image_url: image } = part
      const url = isRecord(image) ? image.url : image
      return [typeof url === 'string' ? url : '']
    })
  })
}

/** Splits chat messages across the CLI's prompt and system-prompt channels. */
export function promptsFromMessages(body: Record<string, unknown>): {
  prompt: string
  systemPrompt: string | undefined
} {
  const messages = Array.isArray(body.messages) ? body.messages : []
  const textsOf = (role: string): string[] =>
    messages.flatMap((m) => (isRecord(m) && m.role === role ? [messageText(m)] : []))
  const systemPrompt = textsOf('system').join('\n')
  const text = messages
    .flatMap((m) =>
      isRecord(m) && (m.role === 'user' || m.role === 'assistant')
        ? [messageText(m)].filter((t) => t !== '')
        : [],
    )
    .join('\n')
  return {
    prompt: text,
    systemPrompt: systemPrompt === '' ? undefined : systemPrompt,
  }
}

/** One base64 image, as a stream-json user message carries it. */
export interface ImageBlock {
  media_type: string
  data: string
}

/** The base64 data-URL image parts of the body, in order; a part that is not one contributes nothing (`unhonourableFields` refuses those first). */
export function imagesOf(body: Record<string, unknown>): ImageBlock[] {
  return imageUrlsOf(body).flatMap((url) => {
    const [, mediaType, data] = DATA_IMAGE.exec(url) ?? []
    return mediaType === undefined || data === undefined
      ? []
      : [{ media_type: mediaType, data: data.replace(/\s/g, '') }]
  })
}

/** The whole turn as the one stream-json user line claude reads on stdin when it has images to see. */
export function claudeUserTurn(prompt: string, images: readonly ImageBlock[]): string {
  const content = [
    ...(prompt === '' ? [] : [{ type: 'text', text: prompt }]),
    ...images.map((image) => ({ type: 'image', source: { type: 'base64', ...image } })),
  ]
  return `${JSON.stringify({ type: 'user', message: { role: 'user', content } })}\n`
}

/** Whether every image part is a base64 data URL; a remote URL is not fetched on the caller's behalf. */
function imagesStageable(body: Record<string, unknown>): boolean {
  return imageUrlsOf(body).every((url) => DATA_IMAGE.test(url))
}

/** The JSON text of a `response_format: {type: "json_schema"}` schema, or `undefined` for any other (or malformed) format. */
export function jsonSchemaOf(body: Record<string, unknown>): string | undefined {
  const format = body.response_format
  if (!isRecord(format) || format.type !== 'json_schema' || !isRecord(format.json_schema)) {
    return undefined
  }
  const { schema } = format.json_schema
  return isRecord(schema) ? JSON.stringify(schema) : undefined
}

/**
 * Whether a field's VALUE demands something no agent CLI has a channel for: the contract is
 * a prompt string in and answer text out, and an agent's own `tools` are engined's read-only
 * floor, so a tool loop cannot cross the boundary and dropping such a field would hand it
 * prose parsed as an answer. Both OpenAI spellings are covered (`functions`/`function_call`
 * and `tools`/`tool_choice`).
 *
 * Keyed on the value: empty `tools`, `tool_choice: "none"`/`"auto"` and `response_format:
 * {type: "text"}` ask for nothing, and several clients send them unconditionally.
 * `parallel_tool_calls` is absent: it constrains how calls are issued, never that any are.
 */
const AGENTIC_UNHONOURABLE: Record<string, (value: unknown) => boolean> = {
  tools: (v) => !Array.isArray(v) || v.length > 0,
  tool_choice: (v) => v !== 'none' && v !== 'auto',
  functions: (v) => !Array.isArray(v) || v.length > 0,
  function_call: (v) => v !== 'none' && v !== 'auto',
  response_format: (v) => !isRecord(v) || v.type !== 'text',
}

/** The two list-of-tools fields, which a `"none"` choice cancels however long the list is. */
const AGENTIC_TOOL_LISTS = new Set(['tools', 'functions'])

/** What a launch can honour beyond prose: only claude takes a json_schema, and images too unless it runs the web-only research floor. */
export interface LaunchShape {
  agent: string
  research: boolean
}

/**
 * Which fields this body carries a demanding value for, in the order a caller would read
 * them back. A caller's `null` unsets a wire default (`withoutCallerNulls`). A `"none"`
 * choice is read across fields: it asks for prose, so the accompanying tool list demands
 * nothing, which is the shape this refusal exists to let through. Image parts are named
 * `image input` unless the launch is claude outside research mode and every image is a data URL.
 */
export function unhonourableFields(body: Record<string, unknown>, shape: LaunchShape): string[] {
  const noneChosen = body.tool_choice === 'none' || body.function_call === 'none'
  const fields = Object.entries(AGENTIC_UNHONOURABLE)
    .filter(([key, demands]) => {
      if (noneChosen && AGENTIC_TOOL_LISTS.has(key)) {
        return false
      }
      if (
        key === 'response_format' &&
        shape.agent === 'claude' &&
        jsonSchemaOf(body) !== undefined
      ) {
        return false
      }
      const value = body[key]
      return value !== undefined && value !== null && demands(value)
    })
    .map(([key]) => key)
  const imagesHonoured = shape.agent === 'claude' && !shape.research && imagesStageable(body)
  return imageUrlsOf(body).length > 0 && !imagesHonoured ? [...fields, 'image input'] : fields
}

/** claude's `--effort` level from `reasoning_effort`: absent is `undefined`, a level the route does not list is an error. Other agents ignore the field. */
export function claudeEffort(
  agent: string,
  body: Record<string, unknown>,
  listed: readonly string[] | undefined,
): string | undefined | { error: string } {
  const level = body.reasoning_effort
  if (agent !== 'claude' || level === undefined || level === null) {
    return undefined
  }
  if (typeof level !== 'string' || !(listed ?? []).includes(level)) {
    return {
      error: `reasoning_effort must be one of: ${(listed ?? []).join(', ') || 'none (the route lists no levels)'}`,
    }
  }
  return level
}
