/**
 * The acceptance probes and their images: each re-proves, against the live door on a
 * timer, a criterion a response cannot signal (a vision request can return a confident,
 * plausible, WRONG description; see `docs/engines.md`).
 *
 * Ground truth is one synthetic image built here: green proves that image on that GGUF
 * and mmproj, not that the Vulkan fault is gone. A vision address that is configured but
 * cannot be asked fails the run (a skip is not a pass); a door with no vision address
 * reports that and exits clean. Lives in `src/` because `test/local/llama.test.ts` and
 * `main.js --probe` share the image and verdict.
 */

import { CONTENT_TYPE, discardBody, JSON_CONTENT_TYPE } from './http.ts'
import type { DiscoveryStatus } from './modelDiscovery.ts'
import {
  readProbeText,
  visionReadRequestBody,
  visionReadVerdict,
  visionRequestBody,
  visionVerdict,
} from './probeImage.ts'
import { PROBES_PATH, type ProbeKind } from './probeStore.ts'
import { probeTranslationQuality, probeTranslations } from './probeTranslation.ts'
import {
  canAnswer,
  eachRow,
  httpProbeError,
  type KeptRow,
  type MenuRow,
  type ProbeLine,
} from './probeTypes.ts'
import { errMessage } from './records.ts'
import { CONTRACT } from './responses.ts'
import {
  CONTENT_ENDPOINT_CHAT,
  CONTENT_ENDPOINT_COMPLETIONS,
  CONTENT_ENDPOINT_RERANK,
  OPENAI_MODELS_PATH,
} from './routeServes.ts'
import { ENGINED_ENGINES_PATH } from './usage.ts'

async function postProbe(
  fetchImpl: typeof fetch,
  url: string,
  body: string,
): Promise<Response | { ok: boolean; skip?: boolean; detail: string }> {
  const res = await fetchImpl(url, {
    method: 'POST',
    headers: { [CONTENT_TYPE]: JSON_CONTENT_TYPE },
    body,
  })
  if (!res.ok) {
    return httpProbeError(res.status, await res.text())
  }
  return res
}

function tagged(kind: ProbeKind, lines: ProbeLine[]): ProbeLine[] {
  return lines.map((l) => ({ ...l, kind }))
}

/** Hands translation and rerank verdicts to the door for its listings; a door that refuses the post (older build) only loses that reporting. */
async function reportProbes(
  doorUrl: string,
  lines: readonly ProbeLine[],
  fetchImpl: typeof fetch,
): Promise<void> {
  const results = lines.flatMap((l) =>
    l.kind === undefined || l.skip === true
      ? []
      : [{ address: l.address, kind: l.kind, quality: l.ok, detail: l.detail }],
  )
  if (results.length === 0) {
    return
  }
  try {
    const res = await postProbe(fetchImpl, `${doorUrl}${PROBES_PATH}`, JSON.stringify({ results }))
    if (res instanceof Response) {
      await discardBody(res)
    }
  } catch {
    // The door being unreachable here was already reported by the menu fetch.
  }
}

interface ProbeReport {
  /** False only when an address answered and got it wrong, or could not be reached at all. A door offering nothing to prove is `true` with one line saying so. */
  ok: boolean
  lines: ProbeLine[]
  /** The door's `discovery` map as `GET /engined/v1/engines` serves it; `--json` uses it to keep `last_error` and `fetched_at`, which text lines do not carry. Absent when that fetch failed. */
  discovery?: Record<string, DiscoveryStatus>
}

/**
 * Whether the running door is new enough for its answers to mean what this probe
 * reads them as: a daemon predating a field would look like "nothing to prove" and
 * exit 0. Read from the door's own `contract`, not guessed from a row's `role`
 * (whisper, tts and comfy rows have none, so that guess failed a healthy box).
 */
async function staleDoorLine(
  doorUrl: string,
  fetchImpl: typeof fetch,
): Promise<ProbeLine | undefined> {
  let contract: unknown
  try {
    const res = await fetchImpl(`${doorUrl}${ENGINED_ENGINES_PATH}`)
    if (!res.ok) {
      await discardBody(res)
      return {
        address: doorUrl,
        ok: false,
        detail: `the door answered http ${res.status} for its own engine list`,
      }
    }
    ;({ contract } = (await res.json()) as { contract?: unknown })
  } catch (err) {
    return {
      address: doorUrl,
      ok: false,
      detail: `the door could not be reached: ${errMessage(err)}`,
    }
  }
  if (contract === CONTRACT) {
    return undefined
  }
  return {
    address: doorUrl,
    ok: false,
    detail: `the running door reports contract ${String(contract)}; this probe ships with ${CONTRACT}. It predates this build -- run scripts/install.sh to bring the daemon up to the bundle this probe ships with.`,
  }
}

/**
 * Every vision address the door lists, probed in turn. `role` is what makes them
 * discoverable (chat and vision share a door path). An address that exists but is
 * `unavailable` fails the run; no vision address at all is not a failure, and the
 * report says so rather than claim a fidelity result.
 */
export async function runProbes(
  doorUrl: string,
  fetchImpl: typeof fetch = fetch,
): Promise<ProbeReport> {
  let rows: MenuRow[]
  try {
    const menu = await fetchImpl(`${doorUrl}${OPENAI_MODELS_PATH}`)
    if (!menu.ok) {
      await discardBody(menu)
      return {
        ok: false,
        lines: [
          {
            address: doorUrl,
            ok: false,
            detail: `the door answered http ${menu.status} for its own model menu`,
          },
        ],
      }
    }
    const body = (await menu.json()) as { data?: MenuRow[] }
    rows = body.data ?? []
  } catch (err) {
    const message = errMessage(err)
    return {
      ok: false,
      lines: [{ address: doorUrl, ok: false, detail: `the door could not be reached: ${message}` }],
    }
  }

  const stale = await staleDoorLine(doorUrl, fetchImpl)
  if (stale !== undefined) {
    return { ok: false, lines: [stale] }
  }

  const proofs = [
    ...(await probeVision(doorUrl, rows, fetchImpl)),
    ...tagged('rerank', await probeRerank(doorUrl, rows, fetchImpl)),
    ...tagged('translation', await probeTranslations(doorUrl, rows, fetchImpl)),
    ...tagged('translation', await probeTranslationQuality(doorUrl, rows, fetchImpl)),
    ...(await probeCompletions(doorUrl, rows, fetchImpl)),
  ]
  // One line for a door with nothing configured to prove, rather than one per
  // family saying the same thing: nothing here is wrong, and a report that
  // says so three times buries the one run where something is.
  const lines =
    proofs.length === 0
      ? [{ address: doorUrl, ok: true, detail: 'no reachable address to prove' }]
      : proofs
  // Findings are advice about the config, not a failed proof: they never fail the run.
  const discovered = await discoveryReport(doorUrl, fetchImpl)
  lines.push(...discovered.lines)
  const ok = lines.every((l) => l.ok)
  await reportProbes(doorUrl, lines, fetchImpl)
  return discovered.discovery === undefined
    ? { ok, lines }
    : { ok, lines, discovery: discovered.discovery }
}

/** Findings as passing lines, plus the discovery map for `--json`: a failed refresh keeps the previous list and sets `last_error`, which is no finding, so only the JSON carries it. */
async function discoveryReport(
  doorUrl: string,
  fetchImpl: typeof fetch,
): Promise<{ lines: ProbeLine[]; discovery?: Record<string, DiscoveryStatus> }> {
  try {
    const res = await fetchImpl(`${doorUrl}${ENGINED_ENGINES_PATH}`)
    if (!res.ok) {
      await discardBody(res)
      return { lines: [] }
    }
    const { discovery } = (await res.json()) as { discovery?: Record<string, DiscoveryStatus> }
    const map = discovery ?? {}
    const lines = Object.entries(map).flatMap(([engine, status]) =>
      status.findings.map((f) => ({
        address: `@/${engine}/${f.route}`,
        ok: true,
        detail: `finding (${f.kind}): ${f.fix}`,
      })),
    )
    return { lines, discovery: map }
  } catch {
    return { lines: [] }
  }
}

/** Shown when a vision route is configured and this run never asked it anything. */
const VISION_UNCHECKED = 'unavailable, so vision fidelity was not checked; a skip is not a pass'

/** Every vision address the door lists, each sent the ground-truth check its own `vision` kind can answer. */
function probeVision(
  doorUrl: string,
  rows: readonly MenuRow[],
  fetchImpl: typeof fetch,
): Promise<ProbeLine[]> {
  return eachRow(
    rows,
    (r) => r.role === 'vision',
    (row) =>
      canAnswer(row.state)
        ? probeOne(doorUrl, row, fetchImpl)
        : Promise.resolve({ ok: false, detail: VISION_UNCHECKED }),
  )
}

/**
 * The rerank ground truth: one query, three documents, exactly one answering it.
 * Results come best-first, so the check is `results[0].index`. Built here so the
 * answer is known by construction.
 */
const RERANK_QUERY = 'How do I stop a running container?'
const RERANK_DOCUMENTS = [
  'Bananas ripen faster when kept in a paper bag.',
  'Run docker stop followed by the container name.',
  'The Treaty of Utrecht was signed in 1713.',
]
/** The index into `RERANK_DOCUMENTS` that answers `RERANK_QUERY`. */
const RERANK_ANSWER = 1

function probeRerank(
  doorUrl: string,
  rows: readonly MenuRow[],
  fetchImpl: typeof fetch,
): Promise<ProbeLine[]> {
  return eachRow(
    rows,
    (r) => r.role === 'rerank' && canAnswer(r.state),
    (row) => probeOneRerank(doorUrl, row.id, fetchImpl),
  )
}

async function probeOneRerank(
  doorUrl: string,
  address: string,
  fetchImpl: typeof fetch,
): Promise<{ ok: boolean; detail: string; skip?: boolean }> {
  try {
    const res = await postProbe(
      fetchImpl,
      `${doorUrl}${CONTENT_ENDPOINT_RERANK}`,
      JSON.stringify({
        model: address,
        query: RERANK_QUERY,
        documents: RERANK_DOCUMENTS,
      }),
    )
    if (!(res instanceof Response)) {
      return res
    }
    const body = (await res.json()) as { results?: { index?: unknown }[] }
    const top = body.results?.[0]?.index
    if (typeof top !== 'number') {
      return { ok: false, detail: 'the reply carried no ranked results' }
    }
    return top === RERANK_ANSWER
      ? { ok: true, detail: `ranked the answering document first (index ${top})` }
      : {
          ok: false,
          detail: `ranked index ${top} first; the document answering the query is index ${RERANK_ANSWER}`,
        }
  } catch (err) {
    return { ok: false, detail: errMessage(err) }
  }
}

/**
 * The fill-in-the-middle ground truth: a known prefix and suffix, checked only for
 * *any* text in the reply, since a real model's first line varies and pinning it
 * would flag a fine daemon.
 */
const FIM_PREFIX = 'def add(a, b):\n    '
const FIM_SUFFIX = '\n\nprint(add(1, 2))\n'
const FIM_MAX_TOKENS = 16

function probeCompletions(
  doorUrl: string,
  rows: readonly MenuRow[],
  fetchImpl: typeof fetch,
): Promise<ProbeLine[]> {
  return eachRow(
    rows,
    (r) =>
      canAnswer(r.state) &&
      Array.isArray(r.serves) &&
      r.serves.includes(CONTENT_ENDPOINT_COMPLETIONS),
    (row) => probeOneCompletion(doorUrl, row.id, fetchImpl),
  )
}

async function probeOneCompletion(
  doorUrl: string,
  address: string,
  fetchImpl: typeof fetch,
): Promise<{ ok: boolean; detail: string; skip?: boolean }> {
  try {
    const res = await postProbe(
      fetchImpl,
      `${doorUrl}${CONTENT_ENDPOINT_COMPLETIONS}`,
      JSON.stringify({
        model: address,
        prompt: FIM_PREFIX,
        suffix: FIM_SUFFIX,
        max_tokens: FIM_MAX_TOKENS,
        stop: ['\n'],
      }),
    )
    if (!(res instanceof Response)) {
      return res
    }
    const body = (await res.json()) as { choices?: { text?: unknown }[] }
    const text = body.choices?.[0]?.text
    if (typeof text !== 'string' || text.trim() === '') {
      return { ok: false, detail: 'the reply carried no completion text' }
    }
    return { ok: true, detail: `completed: ${JSON.stringify(text)}` }
  } catch (err) {
    return { ok: false, detail: errMessage(err) }
  }
}

/**
 * The ground-truth check this route's model can answer. `vision` says the route
 * takes an image, not what the model does with it: `describe` is checked on naming
 * two colours in order, `read` on reading a generated string back. Crossing them
 * fails a working model (PaddleOCR-VL answers the colour question with degenerate repetition).
 */
function checkFor(row: KeptRow):
  | {
      body: string
      verdict: (reply: string) => { ok: boolean; detail: string }
    }
  | undefined {
  if (row.vision === 'read') {
    const text = readProbeText()
    return {
      body: visionReadRequestBody(row.id, text),
      verdict: (reply) => visionReadVerdict(text, reply),
    }
  }
  if (row.vision === 'describe') {
    return { body: visionRequestBody(row.id), verdict: visionVerdict }
  }
  // Config requires a kind on every vision route, so a row without one came from an
  // older door. Guessing would fail a working model and read as a vision defect.
  return undefined
}

async function probeOne(
  doorUrl: string,
  row: KeptRow,
  fetchImpl: typeof fetch,
): Promise<{ ok: boolean; detail: string; skip?: boolean }> {
  const check = checkFor(row)
  if (check === undefined) {
    return {
      ok: false,
      detail:
        'the running door reports no `vision` kind for this address, so there is no way to tell which check it can answer. It predates this probe -- run scripts/install.sh to bring the daemon up to the bundle this probe ships with.',
    }
  }
  try {
    const res = await postProbe(fetchImpl, `${doorUrl}${CONTENT_ENDPOINT_CHAT}`, check.body)
    if (!(res instanceof Response)) {
      return res
    }
    const body = (await res.json()) as { choices?: { message?: { content?: string } }[] }
    return check.verdict(body.choices?.[0]?.message?.content ?? '')
  } catch (err) {
    return { ok: false, detail: errMessage(err) }
  }
}
