/** What a container spec becomes on the docker command line (mounts, ports, build flags, the digest label deciding whether a running container matches its spec) and what docker's output says about the published port. Pure: no process, no socket. */

import { existsSync, readFileSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import { envString } from './env.ts'
import { isRecord } from './records.ts'
import { shellQuote } from './spec.ts'

import type { RunnableContainerSpec } from './specTypes.ts'
import type { Artifact, Volume } from './types.ts'

const WHITESPACE_RE = /\s/

/** One word of a pasteable fix line: POSIX shell quoting, or on Windows double quotes only where whitespace needs them, since cmd has no single quotes. */
export function fixWord(v: string): string {
  if (process.platform !== 'win32') {
    return shellQuote(v)
  }
  return WHITESPACE_RE.test(v) ? `"${v}"` : v
}

const HOST_PORT_LINE = /^(?<addr>\d{1,3}(?:\.\d{1,3}){3}):(?<port>\d+)$/

/** Carries `specDigest` on every container, so one found running after an unclean exit can say what it was launched from. */
export const SPEC_LABEL = 'engined.spec'

type PortResult = { port: number } | { error: string }

const PORT_MAX = 65_535

/** Far above what a model server's thread pools and llama's per-model children use, far below a fork bomb's reach. */
const PIDS_LIMIT = 4096

/**
 * No capabilities (GPU access is --device plus the group, not a capability), no privilege
 * gain through a setuid binary, and a ceiling on what a compromised container can fork.
 */
const HARDENING = [
  '--cap-drop',
  'ALL',
  '--security-opt',
  'no-new-privileges',
  '--pids-limit',
  String(PIDS_LIMIT),
]

/** The TCP relay that holds an engine's published port, so the engine itself needs no route anywhere. */
export const PROXY_IMAGE =
  'alpine/socat:1.8.1.3@sha256:e8a6e8868a8e6e01d9c2c321a8f8d4474d2d741d962462e5c5a124a8e66a0055'

export function proxyName(containerName: string): string {
  return `${containerName}.proxy`
}

export function networkName(containerName: string): string {
  return `${containerName}.net`
}

export function mountSpec(volume: Volume): string {
  const base = `${volume.name}:${volume.path}`
  return volume.read_only === true ? `${base}:ro` : base
}

/** The host path an artifact lives at when under a bind-mounted volume (`volume.name` an absolute host path); null for a named volume or an artifact baked into the image. */
export function hostPathFor(artifact: Artifact, volumes: readonly Volume[]): string | null {
  for (const volume of volumes) {
    if (!isAbsolute(volume.name)) {
      continue
    }
    if (artifact.path === volume.path) {
      return volume.name
    }
    const prefix = volume.path.endsWith('/') ? volume.path : `${volume.path}/`
    if (artifact.path.startsWith(prefix)) {
      return join(volume.name, artifact.path.slice(volume.path.length))
    }
  }
  return null
}

/** The container side comes from the image: exposing zero or several ports leaves no field to disambiguate with. */
export function parseExposedPort(inspectJson: string, image: string): PortResult {
  // Docker's keys are PascalCase; reading them off a checked record keeps that casing out of our types.
  let parsed: unknown
  try {
    parsed = JSON.parse(inspectJson)
  } catch {
    return { error: `${image}: image inspect was not JSON` }
  }
  const first = Array.isArray(parsed) ? parsed[0] : undefined
  const config = isRecord(first) ? first.Config : undefined
  const exposed = isRecord(config) ? config.ExposedPorts : undefined
  const ports = isRecord(exposed) ? Object.keys(exposed) : []
  if (ports.length === 0) {
    return { error: `${image} exposes no ports` }
  }
  if (ports.length > 1) {
    return { error: `${image} exposes multiple ports: ${ports.join(', ')}` }
  }
  const [port] = ports
  if (port === undefined) {
    return { error: `${image} exposes no ports` }
  }
  const portStr = port.split('/')[0] ?? port
  const number = Number(portStr)
  // An `ExposedPorts` key is arbitrary text: `8000-8010/tcp` and `http/tcp` both parse as
  // JSON but are not one port, and `Number` turns either into NaN, which would reach the
  // proxy as `-p 127.0.0.1::NaN`.
  if (!Number.isInteger(number) || number < 1 || number > PORT_MAX) {
    return { error: `${image} exposes "${port}", which is not a single port` }
  }
  return { port: number }
}

/** `docker port` prints one `address:port` per bound interface, an IPv6 wildcard as a bracketed `[::]` line; the parser skips it rather than match it. */
export function parseHostPort(portOutput: string): number | null {
  for (const line of portOutput.trim().split('\n')) {
    const port = line.trim().match(HOST_PORT_LINE)?.groups?.port
    if (port !== undefined) {
      return Number(port)
    }
  }
  return null
}

/** `docker ps --format {{.Ports}}` prints comma-separated mappings like `127.0.0.1:33103->8006/tcp, [::]:33103->8006/tcp`; the left of each arrow is the shape `parseHostPort` reads, including the `[::]` it declines. */
export function hostBindings(ports: string): string {
  return ports
    .split(',')
    .map((mapping) => mapping.split('->')[0]?.trim() ?? '')
    .join('\n')
}

/** Everything `docker run` takes that comes from the spec, in the order the image needs: flags, then the image, then its argv. */
function specRunArgs(spec: RunnableContainerSpec): string[] {
  const args: string[] = [...HARDENING]
  for (const device of spec.devices) {
    args.push('--device', device)
  }
  for (const group of spec.group_add) {
    args.push('--group-add', group)
  }
  for (const opt of spec.security_opt) {
    args.push('--security-opt', opt)
  }
  if (spec.init) {
    args.push('--init')
  }
  for (const envName of spec.env) {
    const value = envString(envName)
    if (value !== undefined) {
      args.push('-e', `${envName}=${value}`)
    }
  }
  for (const volume of spec.volumes) {
    args.push('-v', mountSpec(volume))
  }
  for (const path of spec.tmpfs ?? []) {
    args.push('--tmpfs', path)
  }
  const [entryBin, ...entryRest] = spec.entrypoint ?? []
  if (entryBin !== undefined) {
    args.push('--entrypoint', entryBin)
  }
  args.push(spec.image, ...entryRest, ...spec.command)
  return args
}

/**
 * What a container was launched from, as one label value. Derived from the argv, not a
 * hand-picked field list, so a new `specRunArgs` field joins the identity automatically.
 * The name and network are excluded: both follow from the engine id.
 */
export function specDigest(spec: RunnableContainerSpec): string {
  return Bun.SHA256.hash(JSON.stringify(specRunArgs(spec)), 'hex')
}

/** One flag per `name=value` line of `<specSource>/<file>`, appended to the spec's `docker build`; `value` maps the right-hand side where not literal. */
function declaredBuildFlags(
  specSource: string,
  file: string,
  flag: string,
  value: (raw: string) => string = (raw) => raw,
): string {
  const path = join(specSource, file)
  if (!existsSync(path)) {
    return ''
  }
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter((line) => line.includes('='))
    .map((line) => {
      const eq = line.indexOf('=')
      return ` ${flag} ${fixWord(`${line.slice(0, eq).trim()}=${value(line.slice(eq + 1).trim())}`)}`
    })
    .join('')
}

/**
 * The `--build-context` flags: one `name=path` per line of `<specSource>/build-contexts`,
 * paths relative to the spec dir. A file two images share is in neither context, and a
 * higher root would pull every engine's files into both; a named context gives each
 * image its own context plus the shared directory.
 */
export function extraBuildContexts(specSource: string): string {
  return declaredBuildFlags(specSource, 'build-contexts', '--build-context', (raw) =>
    resolve(specSource, raw),
  )
}

/** The Dockerfile a spec builds from: its own, or the path in `<specSource>/dockerfile-path` when specs share one recipe. `-f` reads the filesystem, so the context stays the spec dir. */
export function specDockerfile(specSource: string): string {
  const pointer = join(specSource, 'dockerfile-path')
  if (existsSync(pointer)) {
    return resolve(specSource, readFileSync(pointer, 'utf8').trim())
  }
  return join(specSource, 'Dockerfile')
}

/** The `--build-arg` flags: one `name=value` per line of `<specSource>/build-args`. Two images from one Dockerfile differ only here, so each stays a separate build and one failing cannot hold up the other. */
export function extraBuildArgs(specSource: string): string {
  return declaredBuildFlags(specSource, 'build-args', '--build-arg')
}

/** The flags docker never receives from config: the name, and a network that reaches nothing but the engine's own proxy. */
export function buildRunArgs(containerName: string, spec: RunnableContainerSpec): string[] {
  return [
    'run',
    '-d',
    '--name',
    containerName,
    '--network',
    networkName(containerName),
    '--label',
    `${SPEC_LABEL}=${specDigest(spec)}`,
    ...specRunArgs(spec),
  ]
}

/** `--internal` alone still routes the engine to every host listener via the bridge gateway, the door included; an isolated gateway gives the bridge no host address, so the network holds only the engine and its proxy. */
export function networkCreateArgs(containerName: string): string[] {
  return [
    'network',
    'create',
    '--internal',
    '-o',
    'com.docker.network.bridge.gateway_mode_ipv4=isolated',
    '-o',
    'com.docker.network.bridge.gateway_mode_ipv6=isolated',
    networkName(containerName),
  ]
}

/**
 * The proxy starts on docker's default bridge (docker drops `-p` on an internal network)
 * and joins the engine's network after (`docker network connect`), since `run` refuses
 * the default bridge beside a user-defined one. It listens on the engine's container port
 * and resolves the engine by name per connection, so an early connection fails and the
 * readiness poll retries. It carries the engine's spec digest so adoption knows the pair
 * started together.
 */
export function proxyRunArgs(
  containerName: string,
  containerPort: number,
  digest: string,
): string[] {
  return [
    'run',
    '-d',
    '--name',
    proxyName(containerName),
    '--label',
    `${SPEC_LABEL}=${digest}`,
    ...HARDENING,
    '--user',
    '65534:65534',
    '--read-only',
    '-p',
    `127.0.0.1::${containerPort}`,
    PROXY_IMAGE,
    `TCP-LISTEN:${containerPort},fork,reuseaddr`,
    `TCP:${containerName}:${containerPort}`,
  ]
}
