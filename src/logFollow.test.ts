import { expect, test } from 'bun:test'
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { followLogsResponse } from './logFollow.ts'

// fakeDocker is a POSIX shell script, which Windows cannot exec.
const posixTest = process.platform === 'win32' ? test.skip : test

function fakeDocker(body: string): string {
  const bin = join(mkdtempSync(join(tmpdir(), 'logfollow-')), 'docker')
  writeFileSync(bin, `#!/bin/sh\n${body}\n`)
  chmodSync(bin, 0o755)
  return bin
}

posixTest('followLogsResponse: one line event per line from each stream, then exit', async () => {
  const bin = fakeDocker('echo "args:$*"; echo err >&2')
  const res = followLogsResponse('c1', 5, new AbortController().signal, bin)
  const text = await res.text()
  expect(res.headers.get('content-type')).toBe('text/event-stream')
  expect(text).toContain('data: {"stream":"stdout","line":"args:logs -f --tail 5 c1"}')
  expect(text).toContain('data: {"stream":"stderr","line":"err"}')
  expect(text).toContain('event: exit\ndata: {"exitCode":0}')
})

posixTest('followLogsResponse: a caller hanging up kills the docker child', async () => {
  const bin = fakeDocker('echo up; exec sleep 600')
  const abort = new AbortController()
  const res = followLogsResponse('c1', 1, abort.signal, bin)
  const reader = res.body?.getReader()
  const first = await reader?.read()
  expect(new TextDecoder().decode(first?.value)).toContain('"line":"up"')
  abort.abort()
  const rest = await reader?.read()
  expect(rest?.done === true || new TextDecoder().decode(rest?.value).includes('event: exit')).toBe(
    true,
  )
})
