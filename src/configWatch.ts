import { type FSWatcher, watch } from 'node:fs'
import { basename, dirname } from 'node:path'

const DEBOUNCE_MS = 300

/**
 * Calls `onChange` once after the config file settles. Watches the directory,
 * since editors save by rename, which a watch on the file itself loses.
 */
export function watchConfig(
  file: string,
  onChange: () => void,
  watchDir: (dir: string, cb: (event: string, name: string | null) => void) => FSWatcher = (
    d,
    cb,
  ) => watch(d, cb),
  debounceMs: number = DEBOUNCE_MS,
): { stop: () => void } {
  let timer: ReturnType<typeof setTimeout> | undefined
  const target = basename(file)
  const watcher = watchDir(dirname(file), (_event, name) => {
    if (name !== null && name !== target) {
      return
    }
    clearTimeout(timer)
    timer = setTimeout(onChange, debounceMs)
  })
  return {
    stop: () => {
      clearTimeout(timer)
      watcher.close()
    },
  }
}
