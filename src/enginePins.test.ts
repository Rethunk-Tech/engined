import { describe, expect, test } from 'bun:test'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'

const ENGINES = join(dirname(import.meta.dir), 'engines')
const ROOT = dirname(ENGINES)
const TAG_DIGEST = /:[A-Za-z0-9._-]+@sha256:[0-9a-f]{64}/
const GIT_SHA = /@[0-9a-f]{40}/

function dockerfiles(dir: string): string[] {
  const out: string[] = []
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    if (statSync(p).isDirectory()) {
      out.push(...dockerfiles(p))
    } else if (name === 'Dockerfile') {
      out.push(p)
    }
  }
  return out
}

function instructionLines(text: string): string[] {
  return text
    .replace(/\\\n/g, ' ')
    .split('\n')
    .filter((line) => {
      const t = line.trim()
      return t.length > 0 && !t.startsWith('#')
    })
}

function copyFromSource(line: string): string | undefined {
  const m = line.match(/COPY --from=(\S+)/)
  return m?.[1]
}

function isStageOrContext(source: string): boolean {
  return /^[A-Za-z][A-Za-z0-9_-]*$/.test(source)
}

test('install.sh pins the TLS terminator image by digest', () => {
  const script = readFileSync(join(ROOT, 'scripts', 'install.sh'), 'utf8')
  expect(script).toMatch(new RegExp(`CADDY_IMAGE="\\S+${TAG_DIGEST.source}"`))
})

test('dependabot docker covers every Dockerfile directory', () => {
  const yml = readFileSync(join(ROOT, '.github', 'dependabot.yml'), 'utf8')
  expect(yml).toMatch(/package-ecosystem:\s*docker\b/)
  for (const file of dockerfiles(ENGINES)) {
    const dir = `/${relative(ROOT, dirname(file)).replaceAll('\\', '/')}`
    expect(yml).toContain(dir)
  }
})

describe('engine Dockerfiles pin every build input', () => {
  const files = dockerfiles(ENGINES)
  test('engines/ contains Dockerfiles', () => {
    expect(files.length).toBeGreaterThan(0)
  })

  for (const file of files) {
    const rel = file.slice(ENGINES.length + 1)
    test(`${rel} has no floating tags, branch refs, or unpinned wheels`, () => {
      const lines = instructionLines(readFileSync(file, 'utf8'))
      const joined = lines.join('\n')
      expect(joined).not.toMatch(/:(latest|master|main)(?:\s|@|$)/)
      expect(joined).not.toMatch(/git\+https?:\/\/\S+@(master|main|HEAD)\b/)
      expect(joined).not.toMatch(/huggingface\.co\/\S+\/resolve\/main\//)
      expect(joined).not.toMatch(/git clone --branch /)

      const stages = new Set(
        lines.flatMap((line) => line.match(/^FROM\s+\S+\s+AS\s+(\S+)/i)?.[1] ?? []),
      )
      const unpinned = lines.filter((line) => {
        const from = copyFromSource(line)
        const floatingCopy =
          from !== undefined &&
          !isStageOrContext(from) &&
          (!TAG_DIGEST.test(from) || /:latest(?:@|$)/.test(from))
        const fromImage = line.trim().match(/^FROM\s+(\S+)/)?.[1]
        const unpinnedFrom =
          fromImage !== undefined && !stages.has(fromImage) && !TAG_DIGEST.test(line)
        const unpinnedGit = line.includes('git+') && !GIT_SHA.test(line)
        const torchInstall =
          /pip install/.test(line) &&
          line
            .slice(line.indexOf('pip install'))
            .split(/\s+/)
            .some((tok) => tok === 'torch' || tok === 'torchvision' || tok === 'torchaudio')
        return unpinnedFrom || floatingCopy || unpinnedGit || torchInstall
      })
      expect(unpinned).toEqual([])
    })
  }
})

test('every torch image carries the same torch-venv stage, so docker stores that layer once', () => {
  const stage = (file: string) =>
    readFileSync(file, 'utf8').match(
      /^# The torch-venv stage[\s\S]*?strip_gpu_targets\.py[^\n]*$/m,
    )?.[0]
  const torchImages = dockerfiles(ENGINES).filter((f) =>
    readFileSync(f, 'utf8').includes(' AS torch-venv'),
  )
  expect(torchImages.length).toBe(3)
  const [first, ...rest] = torchImages.map(stage)
  expect(first).toBeDefined()
  for (const other of rest) {
    expect(other).toBe(first)
  }
})
