/**
 * What an agentic hop reads off the caller's chat body: the prompt channels,
 * the fields no agent CLI can honour, and the claude-only fields it can
 * (`reasoning_effort`, `response_format` json_schema, image parts).
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { messageText } from './llamaSlots.ts'
import { isRecord } from './records.ts'

/** Where staged images live inside the workdir, which is the one directory claude's Read tool can open. */
const IMAGE_DIR_PREFIX = '.engined-images-'

const DATA_IMAGE = /^data:image\/(png|jpeg|gif|webp);base64,([A-Za-z0-9+/=\s]+)$/

const IMAGE_EXTENSION: Record<string, string> = {
  png: 'png',
  jpeg: 'jpg',
  gif: 'gif',
  webp: 'webp',
}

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

/** Splits chat messages across the CLI's prompt and system-prompt channels; `imagePaths` are named at the end of the prompt for the CLI's Read tool. */
export function promptsFromMessages(
  body: Record<string, unknown>,
  imagePaths: readonly string[] = [],
): {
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
  const attached =
    imagePaths.length === 0
      ? ''
      : `\n\nImages attached to this request, open each with the Read tool:\n${imagePaths.join('\n')}`
  return {
    prompt: `${text}${attached}`,
    systemPrompt: systemPrompt === '' ? undefined : systemPrompt,
  }
}

/**
 * Image parts staged as files under the workdir, named in the prompt, and
 * removed when `cleanup` runs. Absent when the body carries none.
 */
export interface StagedImages {
  paths: string[]
  cleanup: () => void
}

/** Writes each data-URL image part into a fresh directory under `workdir`; `undefined` when the body has no image parts. */
export function stageImages(
  workdir: string,
  body: Record<string, unknown>,
): StagedImages | undefined {
  const urls = imageUrlsOf(body)
  if (urls.length === 0) {
    return undefined
  }
  mkdirSync(workdir, { recursive: true })
  const dir = mkdtempSync(join(workdir, IMAGE_DIR_PREFIX))
  const paths = urls.map((url, i) => {
    const [, kind = '', data = ''] = DATA_IMAGE.exec(url) ?? []
    const path = join(dir, `image-${i + 1}.${IMAGE_EXTENSION[kind] ?? 'bin'}`)
    writeFileSync(path, Buffer.from(data, 'base64'))
    return path
  })
  return { paths, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

/** Whether every image part is a data URL of a type claude's Read tool opens; a remote URL is not fetched on the caller's behalf. */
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
 * Whether a field's VALUE demands something no agent CLI has a channel for:
 * `agents.ts`'s whole contract is a prompt string in and answer text out
 * (`parse` yields a `result` string, `delta` an answer fragment), and an
 * agent's own `tools` are engined's read-only floor rather than the
 * caller's. So neither half of a tool loop can cross the boundary in either
 * direction, and dropping such a field silently hands a caller's tool loop
 * prose it will parse as an answer.
 *
 * Both spellings are here: a client sending OpenAI's original
 * `functions`/`function_call` pair asks for exactly what `tools`/
 * `tool_choice` asks for, so covering only the newer names leaves the same
 * tool loop reading prose under a different key.
 *
 * Keyed on the value and not the key, because the values that ask for
 * nothing are exactly what an agent already does: an empty `tools` offers
 * none, `tool_choice: "none"` forbids them outright, `"auto"` permits prose,
 * and `response_format: {type: "text"}` IS prose. Several
 * OpenAI-compatible clients send those unconditionally, and refusing them
 * would refuse traffic that wants nothing.
 *
 * `parallel_tool_calls` is absent: it constrains how tool calls are issued,
 * never that any are, so a body carrying it either also carries a `tools`
 * that demands them or asks for nothing at all.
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
 * Which of those fields this body carries a demanding value for, in the
 * order a caller would read them back. A caller's `null` unsets a wire
 * default (`withoutCallerNulls`) rather than demanding anything.
 *
 * A `"none"` choice is read across fields, not just on its own: it is the
 * caller asking for prose outright, so the tool list it accompanies demands
 * nothing either -- and a client that sends `"none"` is by definition one
 * carrying a list, which is the very shape this refusal exists to let
 * through.
 *
 * Image parts are named as `image input` unless the launch is claude outside
 * research mode and every image is a data URL it can be handed as a file.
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
