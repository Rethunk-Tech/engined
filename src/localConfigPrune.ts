/**
 * The local test tier loads the operator's real `config.example.toml`, and
 * `loadConfig` refuses the whole file when any one route's weights are absent
 * from this box. These helpers drop just the routes whose files are missing so
 * every other suite still runs, and name each missing file for the skip reason.
 */

import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import process from 'node:process'
import { loadConfig } from './config.ts'
import type { Config } from './types.ts'

const MISSING_FILENAME = /"filename" does not exist at "([^"]+)"/
const TABLE_HEADER = /^\s*\[\[?\s*([A-Za-z0-9_.-]+)\s*\]\]?\s*(#.*)?$/
const FILENAME_LINE = /^\s*filename\s*=\s*"([^"]*)"/

/** Each `[[<table>]]` block with its `[<table>.*]` sub-tables, as `[start, end)` line ranges. */
export function tableBlocks(lines: readonly string[], table: string): [number, number][] {
  const blocks: [number, number][] = []
  let start = -1
  const close = (end: number): void => {
    if (start !== -1) {
      blocks.push([start, end])
      start = -1
    }
  }
  lines.forEach((line, i) => {
    const header = TABLE_HEADER.exec(line)?.[1]
    if (header === undefined) {
      return
    }
    if (header === table && line.trimStart().startsWith('[[')) {
      close(i)
      start = i
    } else if (!header.startsWith(`${table}.`)) {
      close(i)
    }
  })
  close(lines.length)
  return blocks
}

/** Lines outside every `[from, to)` range, joined back into the file's text. */
export function dropRanges(lines: readonly string[], ranges: readonly [number, number][]): string {
  return lines.filter((_, i) => !ranges.some(([from, to]) => i >= from && i < to)).join('\n')
}

/** The `"@/engine/model"` address a `[[route]]` block answers to, quoted as a hop or `wire_model` names it. */
function routeAddress(block: readonly string[]): string | undefined {
  const value = (key: string) =>
    block
      .map((l) => new RegExp(`^\\s*${key}\\s*=\\s*"([^"]*)"`).exec(l)?.[1])
      .find((v) => v !== undefined)
  const engine = value('engine')
  const model = value('model')
  return engine === undefined || model === undefined ? undefined : `"@/${engine}/${model}"`
}

/**
 * `toml` without every `[[route]]` block (and its sub-tables) whose `filename` is
 * `filename`, nor any route or chain that names a dropped route's address, since
 * `loadConfig` refuses a reference to a route that is gone. `dropped` counts every block.
 */
export function dropRoutesWithFilename(
  toml: string,
  filename: string,
): { toml: string; dropped: number } {
  const lines = toml.split('\n')
  const routes = tableBlocks(lines, 'route')
  const candidates = [...routes, ...tableBlocks(lines, 'chain')]
  const drop = routes.filter(([from, to]) =>
    lines.slice(from, to).some((l) => FILENAME_LINE.exec(l)?.[1] === filename),
  )
  // for-of also visits the blocks pushed below, which is what makes the drop transitive.
  for (const [from, to] of drop) {
    const address = routeAddress(lines.slice(from, to))
    if (address === undefined) {
      continue
    }
    for (const block of candidates) {
      if (
        !drop.includes(block) &&
        lines.slice(block[0], block[1]).some((l) => l.includes(address))
      ) {
        drop.push(block)
      }
    }
  }
  return { toml: dropRanges(lines, drop), dropped: drop.length }
}

/** The `filename` values in `toml` that `target` (an absolute path) ends with. */
function filenameFor(toml: string, target: string): string | undefined {
  return toml
    .split('\n')
    .map((l) => FILENAME_LINE.exec(l)?.[1])
    .find((name) => name !== undefined && target.replaceAll('\\', '/').endsWith(`/${name}`))
}

/**
 * `loadConfig(file)`, except that a route whose weights file is absent is dropped
 * (and its path reported in `missing`) instead of failing the whole load. Any
 * other error propagates. The pruned copy sits beside `file` so relative paths
 * and `config.d` resolve as for the real one, and is removed before returning.
 */
export function loadConfigWithoutMissingWeights(
  file: string,
  enginesRoot: string,
): { config: Config; missing: string[] } {
  const missing: string[] = []
  let toml = readFileSync(file, 'utf8')
  const copy = join(dirname(file), `.pruned-${process.pid}.toml`)
  try {
    for (let current = file; ; current = copy) {
      if (missing.length > 0) {
        writeFileSync(copy, toml)
      }
      try {
        return { config: loadConfig(current, enginesRoot), missing }
      } catch (err) {
        const target = MISSING_FILENAME.exec(err instanceof Error ? err.message : '')?.[1]
        const filename = target === undefined ? undefined : filenameFor(toml, target)
        if (target === undefined || filename === undefined || missing.includes(target)) {
          throw err
        }
        missing.push(target)
        ;({ toml } = dropRoutesWithFilename(toml, filename))
      }
    }
  } finally {
    if (existsSync(copy)) {
      rmSync(copy)
    }
  }
}
