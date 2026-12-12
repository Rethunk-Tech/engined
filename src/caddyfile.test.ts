import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { caddyfileExit, renderCaddyfile } from './caddyfile.ts'
import { assignEnv, clearEnv, envString } from './env.ts'
import { makeTestRoot } from './test-support.ts'

const TEMPLATE = readFileSync(
  join(import.meta.dir, '..', 'deploy', 'Caddyfile.cursor'),
  'utf8',
).replaceAll('\r\n', '\n')

test('the config UI site is added only for a bridged name, and the template stays the Cursor door otherwise', () => {
  expect(renderCaddyfile(TEMPLATE, undefined)).toBe(TEMPLATE)
  const out = renderCaddyfile(TEMPLATE, { host: 'engined.lan', port: 29_202, hop: 'hop-secret' })
  expect(out).toContain('https://engined.lan:29444 {')
  expect(out).toContain('reverse_proxy 127.0.0.1:29202 {')
  expect(out).toContain('header_up X-Engined-Hop hop-secret')
  expect(out).toContain('engined.localhost:29443 {')
  expect(out.indexOf('engined.lan')).toBeGreaterThan(out.indexOf('engined.localhost'))
})

test('the renderer emits skip_install_trust and tab indentation, matching caddy fmt', () => {
  const plain = renderCaddyfile(TEMPLATE, undefined)
  expect(plain).toContain('\tskip_install_trust\n')
  expect(plain).not.toMatch(/^[ ]+/m)
  const spaced = TEMPLATE.replace('\tskip_install_trust\n', '    skip_install_trust\n').replace(
    '\n{',
    '\n\n{',
  )
  expect(renderCaddyfile(spaced, undefined)).toBe(TEMPLATE)
  const out = renderCaddyfile(TEMPLATE, { host: 'engined.lan', port: 29_202, hop: 'hop-secret' })
  expect(out).toContain('\ttls internal\n')
  expect(out).toContain('\t\theader_up X-Engined-Hop hop-secret\n')
  expect(out).not.toMatch(/^[ ]+/m)
})

function withEnv(vars: Record<string, string>, run: () => void): void {
  const saved = Object.keys(vars).map((k) => [k, envString(k)] as const)
  for (const [k, v] of Object.entries(vars)) {
    assignEnv(k, v)
  }
  try {
    run()
  } finally {
    for (const [k, v] of saved) {
      if (v === undefined) {
        clearEnv(k)
      } else {
        assignEnv(k, v)
      }
    }
  }
}

const SCRATCH = makeTestRoot('engined-caddyfile-')

function caddyfileFixture(configToml: string | undefined) {
  const home = mkdtempSync(join(SCRATCH, 'home-'))
  if (configToml !== undefined) {
    mkdirSync(join(home, 'engined'))
    writeFileSync(join(home, 'engined', 'config.toml'), configToml)
  }
  const dir = mkdtempSync(join(SCRATCH, 'out-'))
  const template = join(dir, 'Caddyfile.in')
  writeFileSync(template, TEMPLATE)
  return {
    template,
    out: join(dir, 'Caddyfile'),
    env: {
      XDG_CONFIG_HOME: home,
      XDG_STATE_HOME: join(home, 'state'),
      ENGINED_INSTALL_DIR: join(import.meta.dir, '..'),
    },
  }
}

test('caddyfileExit writes the config UI site when configsvc is enabled on a non-loopback host', () => {
  const f = caddyfileFixture('[configsvc]\nenable = true\nhost = "engined.lan"\n')
  const lines: string[] = []
  withEnv(f.env, () => {
    expect(caddyfileExit([f.template, f.out], (l) => lines.push(l))).toBe(0)
  })
  expect(readFileSync(f.out, 'utf8')).toContain('https://engined.lan:29444 {')
  expect(lines).toEqual([])
})

test('caddyfileExit renders the Cursor door alone, and says so, when the config does not load', () => {
  const f = caddyfileFixture('listen_port = "not a port"\n')
  const lines: string[] = []
  withEnv(f.env, () => {
    expect(caddyfileExit([f.template, f.out], (l) => lines.push(l))).toBe(0)
  })
  expect(readFileSync(f.out, 'utf8')).toBe(renderCaddyfile(TEMPLATE, undefined))
  expect(lines).toHaveLength(1)
  expect(lines[0]).toContain('config does not load')
})
