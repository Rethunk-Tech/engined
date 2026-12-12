import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { watchConfig } from './configWatch.ts'

test('a burst of saves to the config file reloads once; other files are ignored', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'engined-watch-'))
  mkdirSync(dir, { recursive: true })
  const file = join(dir, 'config.toml')
  let calls = 0
  let resolve: () => void = () => undefined
  const done = new Promise<void>((r) => {
    resolve = r
  })
  const w = watchConfig(
    file,
    () => {
      calls += 1
      resolve()
    },
    undefined,
    50,
  )
  writeFileSync(join(dir, 'other.txt'), 'x')
  writeFileSync(file, 'a')
  writeFileSync(file, 'b')
  writeFileSync(file, 'c')
  await done
  await Bun.sleep(150)
  w.stop()
  expect(calls).toBe(1)
})
