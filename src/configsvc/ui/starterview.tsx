import { useEffect, useRef, useState } from 'preact/hooks'
import { setDraft } from './actions.ts'
import { call, fork } from './api.ts'
import { report, runDoctor } from './data.ts'
import { postStream } from './sse.ts'
import {
  agentMissing,
  blockers,
  type Candidate,
  localFirst,
  needsWeights,
  type Pick,
  proposedByDefault,
  starterOps,
  untouchedFirstRun,
} from './starter.ts'
import { snapshot } from './store.ts'
import { formatBytes } from './suggest.ts'
import { About, DiffView, KindPill } from './widgets.tsx'

const USE_THIS_PROPOSAL = 'Use this proposal'
const CHECKING = 'Checking what this computer can run…'
const NOTHING_PICKED =
  'Nothing picked yet can run, so saving this would serve nothing. Pick an engine above: an agent CLI (claude, cursor) needs its CLI installed and signed in on this account; a local model needs its weights file in the folder named above.'
const PROPOSAL = 'Proposal'
const KEEP_LOCAL = 'Keep everything on this computer: leave out the agent CLIs'
const WINDOWS_SANDBOX =
  'Run the agent CLIs in the Windows sandbox (experimental: an AppContainer per call, not yet tested on real Windows). Without it, Windows refuses them.'
const SENDS_PROMPTS = "Sends every prompt to its vendor's cloud, off this computer."
const FIRST_RUN_CONFIG =
  'engined started with the agent CLIs it found on this account, and those send prompts to their vendors. Pick what to run instead; saving this proposal replaces that starting config.'
const THERE_IS_NO_CONFIG =
  'There is no config yet. Pick what to run; the proposal below becomes the pending text, which you review and save.'
const IS_LEFT_OUT_OF = ' is left out of the proposal.'
const PICK_AT_LEAST_ONE = 'Pick at least one weights file; without one, '
const IS_LEFT_OUT_OF_2 = ' is left out of the proposal until the files are there.'
const STILL_PROPOSED =
  ' is still proposed, with what its image ships; files added here later get their own routes.'
const NOT_FOUND = 'Not found on this account: install it (and sign in), then reload this page.'
const YET_SO = ' yet, so '
const NO_WEIGHTS_IN = 'No weights in '
const DOWNLOAD = 'Download'
const DOWNLOADING = 'Downloading '
const DOWNLOAD_ONE = 'Download one of the models this engine ships with: '
const GGUF_HINT =
  ' Put a GGUF language model there (huggingface.co lists them under the gguf library), then reload this page.'

const shippedEngines = () => call<{ engines: Candidate[]; windows: boolean }>('/api/shipped')

function Download(props: { engine: Candidate; done: (file: string) => void }) {
  const { engine, done } = props
  const [file, setFile] = useState(engine.downloads[0] ?? '')
  const [status, setStatus] = useState('')
  const [busy, setBusy] = useState(false)
  const start = () => {
    setBusy(true)
    setStatus('')
    const path = `/api/shipped/${encodeURIComponent(engine.id)}/obtain?file=${encodeURIComponent(file)}`
    fork(
      postStream(path, (frame) => {
        const d = frame.data as { line?: string; exitCode?: number; error?: { message?: string } }
        if (frame.event === 'line' && d.line !== undefined) {
          setStatus(d.line)
        } else if (frame.event === 'exit') {
          if (d.exitCode === 0) {
            setStatus('')
            done(file)
          } else {
            setStatus((s) => `download failed (exit ${d.exitCode}): ${s}`)
          }
        } else if (frame.event === 'error') {
          setStatus(d.error?.message ?? 'download refused')
        }
      }).finally(() => setBusy(false)),
    )
  }
  return (
    <div className="argrow">
      <span className="muted small-text">{DOWNLOAD_ONE}</span>
      <select value={file} disabled={busy} onChange={(e) => setFile(e.currentTarget.value)}>
        {engine.downloads.map((d) => (
          <option key={d} value={d}>
            {d}
          </option>
        ))}
      </select>
      <button type="button" className="small" disabled={busy} onClick={start}>
        {DOWNLOAD}
      </button>
      {busy ? <span className="muted small-text">{`${DOWNLOADING}${file}…`}</span> : null}
      {!busy && status !== '' ? <code className="small-text">{status}</code> : null}
    </div>
  )
}
const SEPARATOR = ': '

type Chosen = Record<string, { on: boolean; files: Record<string, string> }>

/** A lone weights file is the obvious pick; with several, which fit together is the operator's call. */
function onlyFile(engine: Candidate): Record<string, string> {
  const [file, ...rest] = engine.files
  if (file === undefined || rest.length > 0 || !needsWeights(engine)) {
    return {}
  }
  return { [file.path]: engine.kind === 'openai-http' ? 'chat' : '' }
}

/** What each role does, in words for someone who has never configured a model. */
const ROLES: [string, string][] = [
  ['chat', 'chat'],
  ['vision', 'chat about images'],
  ['embedding', 'embeddings, for search'],
  ['rerank', 'reranking, for search'],
]
const USED_FOR = 'used for '
const TO_FIX = ' To fix: '

/** The host checks a blocked engine names, as a person would call them. */
const CHECK_LABELS: Record<string, string> = {
  docker: 'Docker',
  bwrap: 'The agent sandbox (bubblewrap)',
  pasta: "The agent sandbox's network (passt)",
  '/dev/kfd': 'AMD GPU compute (/dev/kfd)',
  '/dev/dri': 'GPU (/dev/dri)',
  keyring: 'The keyring',
  'agent claude': 'Claude Code',
  'agent cursor': 'Cursor CLI',
  'agent opencode': 'opencode',
}

function EngineChoice(props: {
  engine: Candidate
  chosen: Chosen[string] | undefined
  change: (next: Chosen[string]) => void
  downloaded: (file: string) => void
  locked: boolean
}) {
  const { engine, chosen } = props
  const locked = props.locked || agentMissing(engine)
  const blocked = blockers(engine, report.value?.checks ?? [])
  const on = !locked && (chosen?.on ?? false)
  const files = chosen?.files ?? {}
  const rolePerFile = engine.kind === 'openai-http'
  const listsFiles = on && engine.models_dir !== undefined
  const leftOut = needsWeights(engine) ? IS_LEFT_OUT_OF_2 : STILL_PROPOSED
  return (
    <div className="panel">
      <label className="rowhead">
        <input
          type="checkbox"
          checked={on}
          disabled={locked}
          onChange={(e) => props.change({ on: e.currentTarget.checked, files })}
        />
        <strong>{engine.id}</strong>
        <KindPill kind={engine.kind} />
      </label>
      <About info={engine} />
      {engine.kind === 'agentic-cli' ? <p className="muted small-text">{SENDS_PROMPTS}</p> : null}
      {agentMissing(engine) ? <p className="bad small-text">{NOT_FOUND}</p> : null}
      {blocked.map((c) => (
        <p className="bad small-text" key={c.id}>
          {CHECK_LABELS[c.id] ?? c.id}
          {SEPARATOR}
          {`${c.detail}.${c.fix === undefined ? '' : `${TO_FIX}${c.fix}`}`}
        </p>
      ))}
      {listsFiles && engine.files.length === 0 ? (
        <>
          <p className="muted small-text">
            {NO_WEIGHTS_IN}
            {engine.models_path}
            {YET_SO}
            {engine.id}
            {leftOut}
            {engine.kind === 'openai-http' ? GGUF_HINT : ''}
          </p>
          {engine.downloads.length > 0 ? (
            <Download engine={engine} done={props.downloaded} />
          ) : null}
        </>
      ) : null}
      {listsFiles && engine.files.length > 0 ? (
        <>
          {needsWeights(engine) && Object.keys(files).length === 0 ? (
            <p className="muted small-text">
              {PICK_AT_LEAST_ONE}
              {engine.id}
              {IS_LEFT_OUT_OF}
            </p>
          ) : null}
          {engine.files.map((f) => (
            <div className="argrow" key={f.path}>
              <label>
                <input
                  type="checkbox"
                  checked={f.path in files}
                  onChange={(e) => {
                    const next = { ...files }
                    if (e.currentTarget.checked) {
                      next[f.path] = rolePerFile ? 'chat' : ''
                    } else {
                      delete next[f.path]
                    }
                    props.change({ on, files: next })
                  }}
                />{' '}
                <code>{f.path}</code>
              </label>
              <span className="muted small-text">
                {formatBytes(f.bytes)}
                {f.gguf?.quantization === undefined ? '' : ` · ${f.gguf.quantization}`}
              </span>
              {rolePerFile && f.path in files ? (
                <label className="muted small-text">
                  {USED_FOR}
                  <select
                    value={files[f.path]}
                    onChange={(e) =>
                      props.change({ on, files: { ...files, [f.path]: e.currentTarget.value } })
                    }
                  >
                    {ROLES.map(([role, label]) => (
                      <option key={role} value={role}>
                        {label}
                      </option>
                    ))}
                  </select>
                </label>
              ) : null}
            </div>
          ))}
        </>
      ) : null}
    </div>
  )
}

function loadShipped(
  setEngines: (engines: Candidate[]) => void,
  setWindows: (windows: boolean) => void,
): void {
  fork(
    shippedEngines().then((r) => {
      setEngines(r.engines)
      setWindows(r.windows)
    }),
  )
}

export function StarterView() {
  const [engines, setEngines] = useState<Candidate[]>()
  const [chosen, setChosen] = useState<Chosen>({})
  const [preview, setPreview] = useState<{ text: string; diff: string }>()
  const [error, setError] = useState<string>()
  const [localOnly, setLocalOnly] = useState(false)
  const [windows, setWindows] = useState(false)
  const [winSandbox, setWinSandbox] = useState(false)
  const agentsOff = localOnly || (windows && !winSandbox)
  useEffect(() => {
    fork(runDoctor())
    loadShipped(setEngines, setWindows)
  }, [])
  const checks = report.value?.checks
  const previewSeq = useRef(0)
  useEffect(() => {
    if (checks === undefined || engines === undefined) {
      return
    }
    setChosen((prev) => {
      const next = { ...prev }
      for (const e of engines) {
        next[e.id] ??= { on: proposedByDefault(e, blockers(e, checks)), files: onlyFile(e) }
      }
      return next
    })
  }, [engines, checks])
  useEffect(() => {
    const picks: Pick[] = (engines ?? []).flatMap((engine) => {
      const c = chosen[engine.id]
      return c?.on && !(agentsOff && engine.kind === 'agentic-cli')
        ? [
            {
              engine,
              files: Object.entries(c.files).map(([path, role]) => ({
                path,
                role: role || undefined,
              })),
            },
          ]
        : []
    })
    const saved = snapshot.value?.text ?? ''
    const base = untouchedFirstRun(saved) ? '' : saved
    // Only the newest click's answer may land: an older, slower one would show a stale proposal.
    previewSeq.current += 1
    const mine = previewSeq.current
    fork(
      call<{ text: string; diff: string }>('/api/edit', {
        text: base,
        ops: starterOps(picks, windows && winSandbox),
      })
        .then((r) => {
          if (mine === previewSeq.current) {
            setPreview(r)
            setError(undefined)
          }
        })
        .catch((e: unknown) => {
          if (mine === previewSeq.current) {
            setError(e instanceof Error ? e.message : String(e))
          }
        }),
    )
  }, [engines, chosen, agentsOff, windows, winSandbox])
  // Until both answer, the proposal holds nothing but the local upstream; saving that is a config that serves nothing.
  const loaded = engines !== undefined && checks !== undefined
  const empty = preview !== undefined && !preview.text.includes('[[engine]]')
  if (!loaded) {
    return (
      <section>
        <p className="muted">{CHECKING}</p>
      </section>
    )
  }
  const intro = untouchedFirstRun(snapshot.value?.text ?? '')
    ? FIRST_RUN_CONFIG
    : THERE_IS_NO_CONFIG
  return (
    <section>
      <p className="muted">{intro}</p>
      <label className="rowhead">
        <input
          type="checkbox"
          checked={localOnly}
          onChange={(e) => setLocalOnly(e.currentTarget.checked)}
        />
        {KEEP_LOCAL}
      </label>
      {windows ? (
        <label className="rowhead">
          <input
            type="checkbox"
            checked={winSandbox}
            disabled={localOnly}
            onChange={(e) => setWinSandbox(e.currentTarget.checked)}
          />
          {WINDOWS_SANDBOX}
        </label>
      ) : null}
      {localFirst(engines).map((e) => (
        <EngineChoice
          key={e.id}
          engine={e}
          chosen={chosen[e.id]}
          locked={agentsOff && e.kind === 'agentic-cli'}
          change={(next) => setChosen({ ...chosen, [e.id]: next })}
          downloaded={(file) => {
            setChosen((prev) => ({ ...prev, [e.id]: { on: true, files: { [file]: '' } } }))
            loadShipped(setEngines, setWindows)
          }}
        />
      ))}
      <h3>{PROPOSAL}</h3>
      {error === undefined ? null : <p className="bad">{error}</p>}
      {preview === undefined ? null : <DiffView diff={preview.diff} />}
      {empty ? <p className="bad">{NOTHING_PICKED}</p> : null}
      <button
        type="button"
        className="primary"
        disabled={preview === undefined || empty}
        onClick={() => {
          if (preview !== undefined) {
            setDraft(preview.text)
            location.hash = 'save'
          }
        }}
      >
        {USE_THIS_PROPOSAL}
      </button>
    </section>
  )
}
