import type { ModelCapabilities, Role, VisionKind } from './types.ts'

/** The door's OpenAI-surface paths, spelled once so `serves`, dispatch and the route table cannot disagree silently. */
export const CONTENT_ENDPOINT_CHAT = '/openai/v1/chat/completions'
export const CONTENT_ENDPOINT_EMBEDDINGS = '/openai/v1/embeddings'
export const CONTENT_ENDPOINT_SPEECH = '/openai/v1/audio/speech'
export const CONTENT_ENDPOINT_TRANSCRIPTIONS = '/openai/v1/audio/transcriptions'
export const CONTENT_ENDPOINT_TRANSLATIONS = '/openai/v1/audio/translations'
export const CONTENT_ENDPOINT_IMAGES = '/openai/v1/images/generations'
export const CONTENT_ENDPOINT_IMAGE_EDITS = '/openai/v1/images/edits'
export const CONTENT_ENDPOINT_RERANK = '/openai/v1/rerank'
/** The legacy OpenAI completions shape, mapped onto llama-server's `/infill` — see `completions.ts`. Never claimed by a role: it answers alongside chat on the same route, opted into per route by `fim`, not exclusive to it. */
export const CONTENT_ENDPOINT_COMPLETIONS = '/openai/v1/completions'
/** The OpenAI Responses verb and the Anthropic Messages verb with its token counter: chat-role verbs, answered by llama-server's own `/v1/responses`, `/v1/messages` and `/v1/messages/count_tokens`. */
export const CONTENT_ENDPOINT_RESPONSES = '/openai/v1/responses'
export const CONTENT_ENDPOINT_MESSAGES = '/anthropic/v1/messages'
export const CONTENT_ENDPOINT_COUNT_TOKENS = '/anthropic/v1/messages/count_tokens'
export const OPENAI_MODELS_PATH = '/openai/v1/models'

/**
 * The one door path a role answers to the exclusion of others: `embedding` and `rerank` are
 * dedicated model kinds serving a verb nothing else serves. A role absent here (`chat`,
 * `vision`) answers every unclaimed path its engine serves, so a new role must decide in
 * this one table whether it owns a path.
 */
const ROLE_ENDPOINT: Partial<Record<Role, string>> = {
  embedding: CONTENT_ENDPOINT_EMBEDDINGS,
  rerank: CONTENT_ENDPOINT_RERANK,
}

/** Read off `ROLE_ENDPOINT` itself, never spelled a second time -- a hand-kept copy admits a claimed path to every unclaimed role the moment the two drift. */
const CLAIMED_ENDPOINTS: ReadonlySet<string> = new Set(Object.values(ROLE_ENDPOINT))

/** The subset of a route this answer depends on -- `EngineCapability` and `ResolvedRoute` both satisfy it, so neither has to be reshaped to ask the question. */
interface RouteServesFields {
  role?: Role
  translate?: boolean
  fim?: boolean
}

/**
 * The door paths one route answers, which its engine's `serves` cannot say: a role that
 * claims a path answers only that, one that claims none answers everything unclaimed, and
 * a roleless route (agentic, proxied, media) whatever its engine serves.
 *
 * Translations is decided by the model file, not the role: omitting `translate` does not serve
 * the path, and `translate = true` is an opt-in to a verb whose English can be confidently wrong
 * (inheriting it would hand English-only weights a flag they silently ignore).
 * Completions: every local llama engine lists `/infill`, but not every GGUF suits FIM, so a route opts in with `fim`.
 */
export function routeServes(route: RouteServesFields, engineServes: readonly string[]): string[] {
  const { role, translate, fim } = route
  const byRole =
    role === undefined
      ? [...engineServes]
      : engineServes.filter((path) => {
          const claimed = ROLE_ENDPOINT[role]
          return claimed === undefined ? !CLAIMED_ENDPOINTS.has(path) : path === claimed
        })
  const withTranslate =
    translate === true ? byRole : byRole.filter((path) => path !== CONTENT_ENDPOINT_TRANSLATIONS)
  return fim === true
    ? withTranslate
    : withTranslate.filter((path) => path !== CONTENT_ENDPOINT_COMPLETIONS)
}

/** One route's resolved capability fields with its model (absent `model`: a modelless route's own). Reported per route, not merged: routes on one engine can differ (context window per upstream tier) and merging would silently pick a winner. */
export interface EngineCapability extends ModelCapabilities {
  model?: string
  /** The door paths this one route answers -- see `routeServes`. */
  serves: string[]
  /** This route's inference role -- the same field, for the same reason, as `ModelRow.role`. */
  role?: Role
  /** See `VisionKind`. Absent unless this route is `role = "vision"`. */
  vision?: VisionKind
  /** See `ResolvedRoute.translate`. Absent on every route that did not declare it. */
  translate?: boolean
  /** See `ResolvedRoute.fim`. Absent on every route that did not declare it. */
  fim?: boolean
}
