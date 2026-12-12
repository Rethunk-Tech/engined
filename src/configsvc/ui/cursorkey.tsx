import { useEffect, useState } from 'preact/hooks'
import { editDraft } from './actions.ts'
import { call, fork } from './api.ts'
import { loadSecrets, secrets } from './data.ts'
import { isTable, parseDoc } from './model.ts'
import { draft } from './store.ts'

const EXPLAIN =
  'If this computer is not signed in to Cursor, cursor answers nothing. Paste a Cursor API key (create one in your Cursor dashboard, cursor.com/dashboard) and engined signs cursor in with it. The key goes to the keyring and is never shown again; the agent only ever gets a one-hour login made from it.'
const SAVE_TO_USE = 'Key stored. Save the config to start using it.'

/** Stores a pasted Cursor API key and points `cursor_secret` at it, for a box nobody can log in at. */
export function CursorKeyBox() {
  useEffect(() => fork(loadSecrets()), [])
  const row = secrets.value.find((s) => s.cursor === true)
  const [value, setValue] = useState('')
  const [result, setResult] = useState<string>()
  if (row === undefined) {
    return null
  }
  const ref = { service: row.service, username: row.username }
  const named = isTable(parseDoc(draft.value)?.top.cursor_secret)
  const store = async () => {
    try {
      await call('/api/secret', { ...ref, value: value.trim() })
      setValue('')
      if (!named) {
        await editDraft([{ op: 'setKey', path: ['cursor_secret'], value: ref }])
      }
      setResult(named ? 'Key stored.' : SAVE_TO_USE)
      await loadSecrets()
    } catch (err) {
      setResult(err instanceof Error ? err.message : String(err))
    }
  }
  return (
    <div className="argrow">
      <p className="muted small-text">{EXPLAIN}</p>
      <span className={row.present ? 'ok' : 'bad'}>
        {row.present ? 'Cursor API key stored' : 'no Cursor API key stored'}
      </span>
      <input
        type="password"
        autoComplete="off"
        className="secretvalue"
        placeholder="Cursor API key"
        value={value}
        onInput={(e) => setValue(e.currentTarget.value)}
      />
      <button
        type="button"
        className="small"
        disabled={value.trim() === ''}
        onClick={() => fork(store())}
      >
        {row.present ? 'Replace key' : 'Store key'}
      </button>
      {result === undefined ? null : <span className="muted small-text">{result}</span>}
    </div>
  )
}
