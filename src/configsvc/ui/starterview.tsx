import { useEffect, useState } from 'preact/hooks'
import { setDraft } from './actions.ts'
import { call, fork } from './api.ts'
import { report, runDoctor } from './data.ts'
import {
  blockers,
  type Candidate,
  needsWeights,
  type Pick,
  proposedByDefault,
  starterOps,
} from './starter.ts'
import { snapshot } from './store.ts'
import { formatBytes } from './suggest.ts'
import { About, DiffView, KindPill } from './widgets.tsx'

const USE_THIS_PROPOSAL = 'Use this proposal'
const CHECKING = 'Checking what this computer can run…'
const NOTHING_PICKED =
  'Nothing picked yet can run, so saving this would serve nothing. Pick an engine above: an agent CLI (claude, cursor) needs its CLI installed and signed in on this account; a local model needs its weights file in the folder named above.'
const PROPOSAL = 'Proposal'
const THERE_IS_NO_CONFIG =
  'There is no config yet. Pick what to run; the proposal below becomes the pending text, which you review and save.'
const IS_LEFT_OUT_OF = ' is left out of the proposal.'
const PICK_AT_LEAST_ONE = 'Pick at least one weights file; without one, '
const IS_LEFT_OUT_OF_2 = ' is left out of the proposal until the files are there.'
const YET_SO = ' yet, so '
const NO_WEIGHTS_IN = 'No weights in '
const SEPARATOR = ': '

type Chosen = Record<string, { on: boolean; files: Record<string, string> }>

const ROLES = ['chat', 'vision', 'embedding', 'rerank']

function EngineChoice(props: {
  engine: Candidate
  chosen: Chosen[string] | undefined
  change: (next: Chosen[string]) => void
}) {
  const { engine, chosen } = props
  const blocked = blockers(engine, report.value?.checks ?? [])
  const on = chosen?.on ?? false
  const files = chosen?.files ?? {}
  const rolePerFile = engine.kind === 'openai-http'
  const listsFiles = on && engine.models_dir !== undefined
  return (
    <div className="panel">
      <label className="rowhead">
        <input
          type="checkbox"
          checked={on}
          onChange={(e) => props.change({ on: e.currentTarget.checked, files })}
        />
        <strong>{engine.id}</strong>
        <KindPill kind={engine.kind} />
      </label>
      <About info={engine} />
      {blocked.map((c) => (
        <p className="bad small-text" key={c.id}>
          {c.id}
          {SEPARATOR}
          {c.detail}
          {c.fix === undefined ? '' : ` (${c.fix})`}
        </p>
      ))}
      {listsFiles && engine.files.length === 0 ? (
        <p className="muted small-text">
          {NO_WEIGHTS_IN}
          {engine.models_path}
          {YET_SO}
          {engine.id}
          {IS_LEFT_OUT_OF_2}
        </p>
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
                <select
                  value={files[f.path]}
                  onChange={(e) =>
                    props.change({ on, files: { ...files, [f.path]: e.currentTarget.value } })
                  }
                >
                  {ROLES.map((r) => (
                    <option key={r} value={r}>
                      {r}
                    </option>
                  ))}
                </select>
              ) : null}
            </div>
          ))}
        </>
      ) : null}
    </div>
  )
}

export function StarterView() {
  const [engines, setEngines] = useState<Candidate[]>()
  const [chosen, setChosen] = useState<Chosen>({})
  const [preview, setPreview] = useState<{ text: string; diff: string }>()
  const [error, setError] = useState<string>()
  useEffect(() => {
    fork(runDoctor())
    fork(call<{ engines: Candidate[] }>('/api/shipped').then((r) => setEngines(r.engines)))
  }, [])
  const checks = report.value?.checks
  useEffect(() => {
    if (checks === undefined || engines === undefined) {
      return
    }
    setChosen((prev) => {
      const next = { ...prev }
      for (const e of engines) {
        next[e.id] ??= { on: proposedByDefault(e, blockers(e, checks)), files: {} }
      }
      return next
    })
  }, [engines, checks])
  useEffect(() => {
    const picks: Pick[] = (engines ?? []).flatMap((engine) => {
      const c = chosen[engine.id]
      return c?.on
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
    const base = snapshot.value?.text ?? ''
    fork(
      call<{ text: string; diff: string }>('/api/edit', { text: base, ops: starterOps(picks) })
        .then((r) => {
          setPreview(r)
          setError(undefined)
        })
        .catch((e: unknown) => setError(e instanceof Error ? e.message : String(e))),
    )
  }, [engines, chosen])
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
  return (
    <section>
      <p className="muted">{THERE_IS_NO_CONFIG}</p>
      {engines.map((e) => (
        <EngineChoice
          key={e.id}
          engine={e}
          chosen={chosen[e.id]}
          change={(next) => setChosen({ ...chosen, [e.id]: next })}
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
