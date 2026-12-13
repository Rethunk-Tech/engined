/**
 * Per-container resource accounting, read from inside the container. Attribution comes from the
 * PID namespace: `/proc` in a container lists only its own processes, so a `docker exec` reading
 * `/proc/<pid>/fdinfo` is already scoped to one engine.
 *
 * The exec is required: container processes run as root and `fdinfo` is readable only by the
 * owning UID, so engined (a `systemd --user` unit) reading the host's `/proc` would skip every
 * engine and see only desktop apps while the kernel's amdgpu counters report the engines' memory.
 *
 * Parsing is pure and takes strings (as docker.ts); only the shell snippet needs a container.
 */

import { KIBIBYTE } from './records.ts'

/** `drm-memory-gtt: \t2048 KiB` -- the kernel pads keys, so the key needs trimming. */
const FDINFO_LINE = /^(?<file>[^:]+):(?<key>[^:]+):(?<value>.*)$/
const AMOUNT = /^(\d+)\s*KiB$/
const DIGITS = /^\d+$/

export interface EngineResources {
  /**
   * The container's cgroup memory, in bytes; null when unreadable. Not comparable to
   * `graphics_bytes`: a loaded model lands in GTT, which the cgroup does not account for. It also
   * counts reclaimable page cache, so it spikes after a release and settles on its own; read it
   * as a live figure, never as how much RAM the engine requires.
   */
  memory_bytes: number | null
  /**
   * Graphics memory this container's processes hold, in bytes, or null with no DRM device. VRAM
   * **and** GTT, summed: on an APU both come from one physical pool (the BIOS carve-out is called
   * VRAM), so neither alone describes the footprint.
   */
  graphics_bytes: number | null
}

/** One shell command so a status read costs one `docker exec`: first line the cgroup byte count, second whether a DRM device exists, the rest raw fdinfo. */
export const RESOURCE_PROBE_SH =
  'cat /sys/fs/cgroup/memory.current 2>/dev/null || echo -; ' +
  'if [ -d /dev/dri ]; then echo dri; else echo no-dri; fi; ' +
  "grep -H -e '^drm-client-id' -e '^drm-memory-vram' -e '^drm-memory-gtt' " +
  '/proc/[0-9]*/fdinfo/* 2>/dev/null || true'

function kib(value: string): number {
  const amount: RegExpExecArray | null = AMOUNT.exec(value.trim())
  return Number(amount?.[1] ?? 0)
}

/** One fd's reading, before the per-client fold below collapses the repeats. */
interface FdEntry {
  client?: string
  vram: number
  gtt: number
}

/** One `FILE:key:value` line folded into the entry for its fd. */
function foldLine(perFile: Map<string, FdEntry>, line: string): void {
  const match: RegExpExecArray | null = FDINFO_LINE.exec(line)
  const parts: Partial<Record<string, string>> | undefined = match?.groups
  const file = parts?.file
  const value = parts?.value
  if (parts === undefined || file === undefined || value === undefined) {
    return
  }
  const entry = perFile.get(file) ?? { vram: 0, gtt: 0 }
  switch (parts.key?.trim()) {
    case 'drm-client-id':
      entry.client = value.trim()
      break
    case 'drm-memory-vram':
      entry.vram = kib(value)
      break
    case 'drm-memory-gtt':
      entry.gtt = kib(value)
      break
    default:
      return
  }
  perFile.set(file, entry)
}

/** Sums per DRM client, never per fd: a client appears once per open fd and each copy repeats its whole total, so the largest observation per `drm-client-id` is the real figure. */
export function parseGraphicsBytes(fdinfo: string): number {
  const perFile = new Map<string, FdEntry>()
  for (const line of fdinfo.split('\n')) {
    foldLine(perFile, line)
  }

  const perClient = new Map<string, { vram: number; gtt: number }>()
  for (const [file, entry] of perFile) {
    // An fd with no client id cannot be deduplicated, so it keys on its own path and counts once.
    const key = entry.client ?? file
    const held = perClient.get(key)
    perClient.set(key, {
      vram: Math.max(held?.vram ?? 0, entry.vram),
      gtt: Math.max(held?.gtt ?? 0, entry.gtt),
    })
  }

  let total = 0
  for (const { vram, gtt } of perClient.values()) {
    total += (vram + gtt) * KIBIBYTE
  }
  return total
}

/** Splits `RESOURCE_PROBE_SH`'s output back into the two numbers it carries. */
export function parseResources(stdout: string): EngineResources {
  const [memory = '-', dri = 'no-dri', ...rest] = stdout.split('\n')
  return {
    memory_bytes: DIGITS.test(memory.trim()) ? Number(memory.trim()) : null,
    graphics_bytes: dri.trim() === 'dri' ? parseGraphicsBytes(rest.join('\n')) : null,
  }
}
