/** The Windows half of the AppContainer floor: every call here touches the OS. Pure planning lives in `appcontainer.ts`. */

import { dlopen, FFIType, ptr, read } from 'bun:ffi'
import { mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import process from 'node:process'
import type { AgenticSpawn } from './agentic.ts'
import { sharedInstallCache } from './agenticSandbox.ts'
import type { AgentCli } from './agents.ts'
import {
  APPCONTAINER_SLOTS,
  type AppContainerPlan,
  appContainerEnv,
  appContainerName,
  appContainerPlan,
  appContainerSlotNames,
  CAPABILITY_SIDS,
  commandLine,
  envBlock,
  freeSlot,
  LOOPBACK_LIST_ARGS,
  loopbackArgs,
  parseExemptSids,
  wide,
} from './appcontainer.ts'
import { envString } from './env.ts'
import { copyLogins, sandboxLaunchHome } from './sandbox.ts'

// --- Windows only below: everything past here touches the OS. ---

const ALREADY_EXISTS = 0x80_07_00_b7
const SE_GROUP_ENABLED = 4
const ATTR_HANDLE_LIST = 0x00_02_00_02
const ATTR_SECURITY_CAPABILITIES = 0x00_02_00_09
const EXTENDED_STARTUPINFO_PRESENT = 0x00_08_00_00
const CREATE_SUSPENDED = 0x4
const CREATE_NO_WINDOW = 0x08_00_00_00
const CREATE_UNICODE_ENVIRONMENT = 0x4_00
const STARTF_USESTDHANDLES = 0x1_00
const JOB_EXTENDED_LIMIT_CLASS = 9
const JOB_KILL_ON_CLOSE = 0x20_00
const POLL_MS = 20

type Api = ReturnType<typeof loadApi>

function loadApi() {
  // Loaded lazily: bun:ffi's dlopen of a Windows DLL fails everywhere else.
  const T = FFIType
  const k = dlopen('kernel32.dll', {
    CreatePipe: { args: [T.ptr, T.ptr, T.ptr, T.u32], returns: T.i32 },
    SetHandleInformation: { args: [T.u64, T.u32, T.u32], returns: T.i32 },
    CloseHandle: { args: [T.u64], returns: T.i32 },
    PeekNamedPipe: { args: [T.u64, T.ptr, T.u32, T.ptr, T.ptr, T.ptr], returns: T.i32 },
    ReadFile: { args: [T.u64, T.ptr, T.u32, T.ptr, T.ptr], returns: T.i32 },
    WriteFile: { args: [T.u64, T.ptr, T.u32, T.ptr, T.ptr], returns: T.i32 },
    CreateJobObjectW: { args: [T.ptr, T.ptr], returns: T.u64 },
    SetInformationJobObject: { args: [T.u64, T.i32, T.ptr, T.u32], returns: T.i32 },
    AssignProcessToJobObject: { args: [T.u64, T.u64], returns: T.i32 },
    TerminateJobObject: { args: [T.u64, T.u32], returns: T.i32 },
    ResumeThread: { args: [T.u64], returns: T.u32 },
    WaitForSingleObject: { args: [T.u64, T.u32], returns: T.u32 },
    GetExitCodeProcess: { args: [T.u64, T.ptr], returns: T.i32 },
    InitializeProcThreadAttributeList: { args: [T.ptr, T.u32, T.u32, T.ptr], returns: T.i32 },
    UpdateProcThreadAttribute: {
      args: [T.ptr, T.u32, T.u64, T.ptr, T.u64, T.ptr, T.ptr],
      returns: T.i32,
    },
    DeleteProcThreadAttributeList: { args: [T.ptr], returns: T.void },
    CreateProcessW: {
      args: [T.ptr, T.ptr, T.ptr, T.ptr, T.i32, T.u32, T.ptr, T.ptr, T.ptr, T.ptr],
      returns: T.i32,
    },
    LocalFree: { args: [T.u64], returns: T.u64 },
  }).symbols
  const u = dlopen('userenv.dll', {
    CreateAppContainerProfile: { args: [T.ptr, T.ptr, T.ptr, T.ptr, T.u32, T.ptr], returns: T.i32 },
    DeriveAppContainerSidFromAppContainerName: { args: [T.ptr, T.ptr], returns: T.i32 },
    DeleteAppContainerProfile: { args: [T.ptr], returns: T.i32 },
  }).symbols
  const a = dlopen('advapi32.dll', {
    ConvertStringSidToSidW: { args: [T.ptr, T.ptr], returns: T.i32 },
    ConvertSidToStringSidW: { args: [T.u64, T.ptr], returns: T.i32 },
  }).symbols
  return { k, u, a }
}

let api: Api | undefined
const win = (): Api => {
  api ??= loadApi()
  return api
}

const addr = (buf: Parameters<typeof ptr>[0]): bigint => BigInt(ptr(buf))

function readWide(pointer: bigint): string {
  let out = ''
  for (let i = 0; ; i += 2) {
    const unit = read.u16(Number(pointer), i)
    if (unit === 0) {
      return out
    }
    out += String.fromCharCode(unit)
  }
}

function sidString(sid: bigint): string {
  const { a, k } = win()
  const out = new BigUint64Array(1)
  if (a.ConvertSidToStringSidW(sid, out) === 0) {
    throw new Error('ConvertSidToStringSidW failed')
  }
  const text = readWide(out[0] as bigint)
  k.LocalFree(out[0] as bigint)
  return text
}

interface Profile {
  sid: bigint
  sidText: string
  delete: () => void
}

/** Creates the container profile (or, if the name exists, derives its SID). */
function createProfile(name: string): Profile {
  const { u } = win()
  const wname = wide(name)
  const out = new BigUint64Array(1)
  // The profile's own capability list is empty: capabilities are granted per process (SECURITY_CAPABILITIES), not per profile.
  const hr = u.CreateAppContainerProfile(wname, wname, wname, null, 0, out) >>> 0
  if (hr === ALREADY_EXISTS) {
    const rc = u.DeriveAppContainerSidFromAppContainerName(wname, out) >>> 0
    if (rc !== 0) {
      throw new Error(`DeriveAppContainerSidFromAppContainerName failed: 0x${rc.toString(16)}`)
    }
  } else if (hr !== 0) {
    throw new Error(`CreateAppContainerProfile failed: 0x${hr.toString(16)}`)
  }
  return {
    sid: out[0] as bigint,
    sidText: sidString(out[0] as bigint),
    delete: () => {
      u.DeleteAppContainerProfile(wname)
    },
  }
}

/** The container's SID, derived from its name alone: no profile need exist. */
function containerSid(name: string): string {
  const { u } = win()
  const out = new BigUint64Array(1)
  const rc = u.DeriveAppContainerSidFromAppContainerName(wide(name), out) >>> 0
  if (rc !== 0) {
    throw new Error(`DeriveAppContainerSidFromAppContainerName failed: 0x${rc.toString(16)}`)
  }
  return sidString(out[0] as bigint)
}

const checkNetIsolation = (args: readonly string[]): { ok: boolean; out: string } => {
  const r = Bun.spawnSync(['CheckNetIsolation', ...args], { stdout: 'pipe', stderr: 'pipe' })
  return { ok: r.exitCode === 0, out: `${r.stdout.toString()}${r.stderr.toString()}` }
}

/** Slot names of `agentIds` whose containers are not exempt from the loopback restriction. */
export function loopbackMissing(agentIds: readonly string[]): string[] {
  const listing = checkNetIsolation(LOOPBACK_LIST_ARGS)
  const exempt = parseExemptSids(listing.out)
  return agentIds
    .flatMap(appContainerSlotNames)
    .filter((name) => !exempt.has(containerSid(name).toUpperCase()))
}

/** Elevated: adds or removes the exemption for every slot of every agent. Returns the failures. */
export function setLoopbackExemptions(
  verb: 'add' | 'remove',
  agentIds: readonly string[],
): string[] {
  return agentIds.flatMap(appContainerSlotNames).flatMap((name) => {
    const r = checkNetIsolation(loopbackArgs(verb, containerSid(name)))
    return r.ok ? [] : [`${name}: ${r.out.trim()}`]
  })
}

const busySlots = new Map<string, Set<number>>()

/** `--doctor`: whether a profile can be created on this machine. */
export function probeAppContainer(): { ok: boolean; detail: string } {
  if (process.platform !== 'win32') {
    return { ok: false, detail: 'not Windows' }
  }
  try {
    const profile = createProfile(appContainerName('doctor', 0))
    profile.delete()
    return { ok: true, detail: 'AppContainer profile created and removed' }
  } catch (err) {
    return { ok: false, detail: err instanceof Error ? err.message : String(err) }
  }
}

function icacls(args: string[]): void {
  const r = Bun.spawnSync(['icacls', ...args], { stdout: 'pipe', stderr: 'pipe' })
  if (r.exitCode !== 0) {
    throw new Error(`icacls ${args.join(' ')} failed: ${r.stdout.toString()}${r.stderr.toString()}`)
  }
}

const TRAILING_SEP = /[\\/]+$/

/**
 * Windows already lets every AppContainer read and execute under the system
 * directory (it carries an ALL APPLICATION PACKAGES ACE) and TrustedInstaller
 * owns it, so an `icacls /grant` there is both redundant and denied.
 */
function inSystemTree(path: string): boolean {
  const root = (envString('SystemRoot') ?? 'C:\\Windows').toLowerCase().replace(TRAILING_SEP, '')
  const lower = path.toLowerCase()
  return lower === root || lower.startsWith(`${root}\\`)
}

function grant(sidText: string, plan: AppContainerPlan): void {
  for (const g of plan.grants) {
    if (g.access === 'RX' && inSystemTree(g.path)) {
      continue
    }
    icacls([g.path, '/grant', `*${sidText}:(OI)(CI)${g.access}`])
  }
}

function revoke(sidText: string, plan: AppContainerPlan): void {
  for (const g of plan.grants) {
    if (g.access === 'RX' && inSystemTree(g.path)) {
      continue
    }
    try {
      icacls([g.path, '/remove:g', `*${sidText}`])
    } catch {
      // A path already gone has nothing to revoke.
    }
  }
}

function pipe(sizeHint: number): { read: bigint; write: bigint } {
  const { k } = win()
  const sa = new BigUint64Array(3)
  sa[0] = 24n // nLength; bInheritHandle sits in the next DWORD pair
  new DataView(sa.buffer).setUint32(16, 1, true)
  const r = new BigUint64Array(1)
  const w = new BigUint64Array(1)
  if (k.CreatePipe(r, w, sa, Math.max(65_536, sizeHint)) === 0) {
    throw new Error('CreatePipe failed')
  }
  return { read: r[0] as bigint, write: w[0] as bigint }
}

function drain(handle: bigint, controller: ReadableStreamDefaultController<Uint8Array>): void {
  const { k } = win()
  const avail = new Uint32Array(1)
  while (true) {
    if (k.PeekNamedPipe(handle, null, 0, null, avail, null) === 0 || avail[0] === 0) {
      return
    }
    const buf = new Uint8Array(avail[0] as number)
    const got = new Uint32Array(1)
    if (k.ReadFile(handle, buf, buf.length, got, null) === 0 || got[0] === 0) {
      return
    }
    controller.enqueue(buf.slice(0, got[0]))
  }
}

interface Launched {
  proc: bigint
  job: bigint
  stdout: bigint
  stderr: bigint
}

/** Pipes, kill-on-close job, and the suspended container process, resumed once it is in the job. */
function launch(
  profile: Profile,
  plan: AppContainerPlan,
  argv: readonly string[],
  opts: { cwd: string; env: Record<string, string>; input: Buffer },
): Launched {
  const { k, a } = win()
  const stdin = pipe(opts.input.length)
  const stdout = pipe(0)
  const stderr = pipe(0)
  // Parent-side ends must not be inherited by the child.
  for (const h of [stdin.write, stdout.read, stderr.read]) {
    k.SetHandleInformation(h, 1, 0)
  }
  const job = k.CreateJobObjectW(null, null)
  const limits = new Uint8Array(144)
  new DataView(limits.buffer).setUint32(16, JOB_KILL_ON_CLOSE, true)
  k.SetInformationJobObject(job, JOB_EXTENDED_LIMIT_CLASS, limits, limits.length)

  // SECURITY_CAPABILITIES: container SID, capability array, count.
  const capSid = new BigUint64Array(1)
  a.ConvertStringSidToSidW(wide(CAPABILITY_SIDS.internetClient), capSid)
  const capEntry = new BigUint64Array([capSid[0] as bigint, BigInt(SE_GROUP_ENABLED)])
  const secCaps = new BigUint64Array(3)
  secCaps[0] = profile.sid
  secCaps[1] = addr(capEntry)
  new DataView(secCaps.buffer).setUint32(16, plan.capabilities.length, true)

  const handles = new BigUint64Array([stdin.read, stdout.write, stderr.write])
  const sizeOut = new BigUint64Array(1)
  k.InitializeProcThreadAttributeList(null, 2, 0, sizeOut)
  const attrs = new Uint8Array(Number(sizeOut[0]))
  k.InitializeProcThreadAttributeList(attrs, 2, 0, sizeOut)
  k.UpdateProcThreadAttribute(
    attrs,
    0,
    BigInt(ATTR_SECURITY_CAPABILITIES),
    secCaps,
    24n,
    null,
    null,
  )
  k.UpdateProcThreadAttribute(attrs, 0, BigInt(ATTR_HANDLE_LIST), handles, 24n, null, null)

  const si = new BigUint64Array(14) // STARTUPINFOEXW, 112 bytes
  const siView = new DataView(si.buffer)
  siView.setUint32(0, 112, true)
  siView.setUint32(60, STARTF_USESTDHANDLES, true)
  si[10] = stdin.read
  si[11] = stdout.write
  si[12] = stderr.write
  si[13] = addr(attrs)
  const pi = new BigUint64Array(3) // hProcess, hThread, ids
  const created = k.CreateProcessW(
    null,
    wide(commandLine(argv)),
    null,
    null,
    1,
    EXTENDED_STARTUPINFO_PRESENT | CREATE_SUSPENDED | CREATE_NO_WINDOW | CREATE_UNICODE_ENVIRONMENT,
    envBlock(opts.env),
    wide(opts.cwd),
    si,
    pi,
  )
  // The child's ends are its own now; closing ours is what lets its EOF arrive.
  for (const h of [stdin.read, stdout.write, stderr.write]) {
    k.CloseHandle(h)
  }
  k.DeleteProcThreadAttributeList(attrs)
  if (created === 0) {
    for (const h of [stdin.write, stdout.read, stderr.read, job]) {
      k.CloseHandle(h)
    }
    throw new Error('CreateProcessW failed for the AppContainer launch')
  }
  const [proc, thread] = [pi[0] as bigint, pi[1] as bigint]
  k.AssignProcessToJobObject(job, proc)
  k.ResumeThread(thread)
  k.CloseHandle(thread)
  k.WriteFile(stdin.write, opts.input, opts.input.length, new Uint32Array(1), null)
  k.CloseHandle(stdin.write)
  return { proc, job, stdout: stdout.read, stderr: stderr.read }
}

/** A stream of the pipe's bytes, polled (a sync FFI read would block the loop) until `done()` and the pipe is empty. */
function pipeStream(handle: bigint, done: () => boolean): ReadableStream<Uint8Array<ArrayBuffer>> {
  return new ReadableStream<Uint8Array<ArrayBuffer>>({
    start(controller) {
      const tick = (): void => {
        const finished = done()
        drain(handle, controller as ReadableStreamDefaultController<Uint8Array>)
        if (finished) {
          controller.close()
          return
        }
        setTimeout(tick, POLL_MS)
      }
      tick()
    },
  })
}

/** Runs `argv` as the container and resolves like `defaultAgenticSpawn`. */
function containerSpawn(profile: Profile, plan: AppContainerPlan): AgenticSpawn {
  return async (argv, opts) => {
    const { teeText, tailText } = await import('./agenticStreams.ts')
    const { k } = win()
    const run = launch(profile, plan, argv, {
      cwd: opts.cwd,
      env: opts.env,
      input: Buffer.from(opts.input, 'utf8'),
    })
    let exited = false
    const onAbort = (): void => {
      k.TerminateJobObject(run.job, 1)
    }
    if (opts.signal?.aborted) {
      onAbort()
    } else {
      opts.signal?.addEventListener('abort', onAbort)
    }
    const watch = (async () => {
      while (k.WaitForSingleObject(run.proc, 0) !== 0) {
        await Bun.sleep(POLL_MS)
      }
      exited = true
    })()
    try {
      const [out, err] = await Promise.all([
        teeText(
          pipeStream(run.stdout, () => exited),
          opts.onStdout,
          opts.retain,
        ),
        tailText(pipeStream(run.stderr, () => exited)),
        watch,
      ])
      const code = new Uint32Array(1)
      k.GetExitCodeProcess(run.proc, code)
      if (opts.signal?.aborted) {
        throw new Error('agentic launch aborted')
      }
      return { stdout: out, stderr: err, exitCode: code[0] as number }
    } finally {
      opts.signal?.removeEventListener('abort', onAbort)
      // Kill-on-close takes any straggler of the tree with the job handle.
      for (const h of [run.stdout, run.stderr, run.proc, run.job]) {
        k.CloseHandle(h)
      }
    }
  }
}

/** The AppContainer floor for one launch: grants, profile, env, and the spawn that runs it. */
export function applyAppContainerFloor(
  agent: AgentCli,
  input: {
    workdir: string
    argv: string[]
    env: Record<string, string>
    readOnly: readonly string[]
    writable?: readonly string[]
  },
): { spawn: AgenticSpawn; home: string; cleanup: () => void } {
  const home = sandboxLaunchHome(agent.id)
  const busy = busySlots.get(agent.id) ?? new Set<number>()
  busySlots.set(agent.id, busy)
  const slot = freeSlot(busy)
  if (slot === undefined) {
    throw new Error(`all ${APPCONTAINER_SLOTS} AppContainer slots for "${agent.id}" are in use`)
  }
  busy.add(slot)
  let profile: Profile
  try {
    profile = createProfile(appContainerName(agent.id, slot))
  } catch (err) {
    busy.delete(slot)
    throw err
  }
  let plan: AppContainerPlan | undefined
  const cleanup = (): void => {
    if (plan !== undefined) {
      revoke(profile.sidText, plan)
    }
    profile.delete()
    // The home is engined's own tree; the container's ACE dies with the profile.
    rmSync(home, { recursive: true, force: true })
    // Released last: a concurrent launch taking this slot earlier would have its ACEs stripped by the revoke above.
    busy.delete(slot)
  }
  try {
    copyLogins(home, agent.logins ?? [])
    mkdirSync(join(home, 'tmp'), { recursive: true })
    const cache = agent.pkg === undefined ? undefined : sharedInstallCache(agent)
    if (cache !== undefined) {
      mkdirSync(cache, { recursive: true })
    }
    Object.assign(input.env, appContainerEnv(home, cache))
    plan = appContainerPlan({
      workdir: input.workdir,
      home,
      cache,
      exe: input.argv[0] as string,
      readOnly: input.readOnly,
      writable: input.writable,
    })
    grant(profile.sidText, plan)
    return { spawn: containerSpawn(profile, plan), home, cleanup }
  } catch (err) {
    cleanup()
    throw err
  }
}
