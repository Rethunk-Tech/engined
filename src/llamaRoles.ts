/** Per-role occupancy for the llama router: one resident GGUF per role, a queue for different ones, and the pump that admits them in arrival order. Talks to llama-server only through the `swap` it is handed. */

import type { RoleContention } from './responses.ts'
import type { Role } from './types.ts'

interface RoleWaiter {
  modelId: string
  /** `true` when this waiter's own grant is the one that swapped the resident. */
  resolve: (swapped: boolean) => void
  reject: (err: unknown) => void
}

interface RoleState {
  activeModelId: string | null
  activeCount: number
  /** The door's admission ceiling while `activeModelId` is resident (`capacityFor`'s reading of its merged `parallel`); recomputed on each swap. `Infinity` until a model loads. */
  capacity: number
  queue: RoleWaiter[]
  pumping: boolean
  /** Its resident model is being unloaded to make room for another role; no lease may be granted meanwhile. */
  evicting: boolean
  /** A slot-less load is in flight: the slot is spoken for before `activeModelId` names it. */
  claiming: boolean
  /** Monotonic tick of the last grant or release, for least-recently-used eviction. */
  lastUsed: number
}

interface RoleSchedulerDeps {
  /** Unloads `from` (when a model is resident) and loads `to`, resolving once `to` can serve. */
  swap: (from: string | null, to: string) => Promise<void>
  /** The admission ceiling while `modelId` is resident for `role`. */
  capacityFor: (role: Role, modelId: string) => number
  /** The model `keep_resident` pins this role back to once it drains, if any. */
  pinnedModel: (role: Role) => string | undefined
  /** How many models may be resident at once across all roles (`models_max`). */
  slots: number
}

/**
 * Each role runs its own lane (queue, pump, one resident GGUF); lanes share `slots` resident
 * models, held exactly while `activeModelId !== null`. A role with none takes a free slot, else
 * evicts the least recently used idle role, else waits FIFO in `slotWaiters`. Never evicts a
 * role with leases in flight; `rewarmPinned` never evicts.
 */
export class RoleScheduler {
  private readonly roleStates = new Map<Role, RoleState>()
  private readonly slotWaiters: Role[] = []
  private tick = 0
  private readonly deps: RoleSchedulerDeps

  constructor(deps: RoleSchedulerDeps) {
    this.deps = deps
  }

  /** The model id resident for `role`, or `null`. Read-only: never creates an entry for a role nothing has touched. */
  residentModel(role: Role): string | null {
    return this.roleStates.get(role)?.activeModelId ?? null
  }

  /** Every role currently doing something, for the status report. Read-only and takes no lease: a status read must not queue behind the traffic it describes. */
  contention(): RoleContention[] {
    const busy: RoleContention[] = []
    for (const [role, state] of this.roleStates) {
      if (state.activeCount > 0 || state.queue.length > 0) {
        const row: RoleContention = {
          role,
          active: state.activeCount,
          waiting: state.queue.length,
        }
        if (state.activeCount > 0) {
          if (state.activeModelId !== null) {
            row.model = state.activeModelId
          }
        } else {
          const head = state.queue[0]
          if (head !== undefined) {
            row.model = head.modelId
          }
        }
        busy.push(row)
      }
    }
    return busy
  }

  /** Whether a request for `modelId` would be admitted without waiting behind a swap. */
  isResident(role: Role, modelId: string): boolean {
    const state = this.roleState(role)
    return state.queue.length === 0 && state.activeModelId === modelId
  }

  /**
   * Unloads the resident model of every role (or only `model`'s) through
   * `unload`, leaving the container up. Refuses with `busy` and unloads
   * nothing while any matching role holds a lease, is queued, or is mid-swap.
   */
  async unloadIdle(
    unload: (modelId: string) => Promise<void>,
    model?: string,
  ): Promise<{ unloaded: string[] } | { busy: string[] }> {
    const held = [...this.roleStates.values()].filter(
      (s) => s.activeModelId !== null && (model === undefined || s.activeModelId === model),
    )
    const busy = held.filter(
      (s) => s.activeCount > 0 || s.queue.length > 0 || s.pumping || s.evicting || s.claiming,
    )
    if (busy.length > 0) {
      return { busy: busy.map((s) => s.activeModelId ?? '') }
    }
    const unloaded: string[] = []
    for (const state of held) {
      const id = state.activeModelId ?? ''
      state.evicting = true
      try {
        await unload(id)
        state.activeModelId = null
        state.capacity = Number.POSITIVE_INFINITY
        unloaded.push(id)
      } finally {
        state.evicting = false
        this.wakeSlotWaiter()
      }
    }
    return { unloaded }
  }

  /**
   * A fresh child holds nothing, so no role has a resident model or capacity. `activeCount` is
   * not the child's state: it counts leases callers still hold, and a retried upstream fetch
   * reaches a restart with those live. Zeroing it would let the pump swap out from under them and
   * admit a second full set of requests onto the same llama.cpp slots.
   */
  forgetResidents(): void {
    for (const state of this.roleStates.values()) {
      state.activeModelId = null
      state.capacity = Number.POSITIVE_INFINITY
    }
    for (const role of [...this.slotWaiters]) {
      this.runPump(role)
    }
  }

  private occupied(): number {
    let n = 0
    for (const s of this.roleStates.values()) {
      if (s.activeModelId !== null || s.claiming) {
        n += 1
      }
    }
    return n
  }

  /** The idle slot holder to unload, least recently used first; never one mid-request, mid-pump or already leaving. */
  private pickVictim(except: Role): Role | undefined {
    let best: Role | undefined
    let bestTick = Number.POSITIVE_INFINITY
    for (const [role, s] of this.roleStates) {
      if (
        role !== except &&
        s.activeModelId !== null &&
        s.activeCount === 0 &&
        !s.pumping &&
        !s.evicting &&
        s.lastUsed < bestTick
      ) {
        best = role
        bestTick = s.lastUsed
      }
    }
    return best
  }

  private leaveSlotQueue(role: Role): void {
    const i = this.slotWaiters.indexOf(role)
    if (i !== -1) {
      this.slotWaiters.splice(i, 1)
    }
  }

  /** A slot may have freed: give the longest-waiting slot-less role its turn. */
  private wakeSlotWaiter(): void {
    const [head] = this.slotWaiters
    if (head !== undefined) {
      this.runPump(head)
    }
  }

  private roleState(role: Role): RoleState {
    let state = this.roleStates.get(role)
    if (!state) {
      state = {
        activeModelId: null,
        activeCount: 0,
        capacity: Number.POSITIVE_INFINITY,
        queue: [],
        pumping: false,
        evicting: false,
        claiming: false,
        lastUsed: 0,
      }
      this.roleStates.set(role, state)
    }
    return state
  }

  /**
   * Same-GGUF overlap bypasses the queue up to the role's `capacity`; overflow joins the back in
   * arrival order and waits for `pump()`. `signal` is the caller's hop budget: an abort splices a
   * still-queued waiter out rather than let it resolve late.
   *
   * The bypass also requires an idle pump: a running pump is parked inside a `swap` from
   * `admitAfterSwap` or `rewarmPinned`, which has already unloaded the old GGUF while
   * `activeModelId` still names it, so bypassing would proxy to a model the child no longer holds.
   *
   * Resolves to whether this grant swapped the resident, never a shared flag: a joiner admitted
   * later onto the now-resident model must report false.
   */
  acquire(role: Role, modelId: string, signal?: AbortSignal | null): Promise<boolean> {
    const state = this.roleState(role)
    return new Promise<boolean>((resolve, reject) => {
      if (
        !(state.pumping || state.evicting) &&
        state.queue.length === 0 &&
        state.activeModelId === modelId &&
        state.activeCount < state.capacity
      ) {
        state.activeCount += 1
        this.tick += 1
        state.lastUsed = this.tick
        resolve(false)
        return
      }
      let onAbort: (() => void) | undefined
      const cleanup = () => {
        if (onAbort) {
          signal?.removeEventListener('abort', onAbort)
        }
      }
      const waiter: RoleWaiter = {
        modelId,
        resolve: (swapped) => {
          cleanup()
          resolve(swapped)
        },
        reject: (err) => {
          cleanup()
          reject(err)
        },
      }
      state.queue.push(waiter)
      if (signal) {
        onAbort = () => {
          const idx = state.queue.indexOf(waiter)
          if (idx === -1) {
            return
          }
          state.queue.splice(idx, 1)
          if (state.queue.length === 0 && state.activeModelId === null) {
            this.leaveSlotQueue(role)
            this.wakeSlotWaiter()
          }
          waiter.reject(signal.reason ?? new Error('lease request aborted while queued'))
        }
        if (signal.aborted) {
          onAbort()
          return
        }
        signal.addEventListener('abort', onAbort, { once: true })
      }
      this.runPump(role)
    })
  }

  release(role: Role): void {
    const state = this.roleState(role)
    state.activeCount = Math.max(0, state.activeCount - 1)
    this.tick += 1
    state.lastUsed = this.tick
    this.runPump(role)
  }

  /** Reloads what `keep_resident` asked this role to hold once drained; true when it swapped. A failed re-warm is nobody's request to fail: dropped, retried on the next release. */
  private async rewarmPinned(role: Role, state: RoleState): Promise<boolean> {
    const pinned = this.deps.pinnedModel(role)
    if (pinned === undefined || state.activeCount > 0 || state.activeModelId === pinned) {
      return false
    }
    const needsSlot = state.activeModelId === null
    if (needsSlot && (this.occupied() >= this.deps.slots || this.slotWaiters.length > 0)) {
      return false
    }
    state.claiming = needsSlot
    try {
      await this.deps.swap(state.activeModelId, pinned)
    } catch {
      return false
    } finally {
      state.claiming = false
    }
    state.activeModelId = pinned
    state.capacity = this.deps.capacityFor(role, pinned)
    return true
  }

  /** `pump` itself never rejects -- a failed swap is routed to its waiter's own `reject` -- so a catch here only guards a bug in pump. */
  private runPump(role: Role): void {
    this.pump(role).catch((_err: unknown) => {
      // pump() never rejects by design; nothing to do beyond not crashing.
    })
  }

  /**
   * Grants queued entries matching the resident up to its `capacity`; the rest wait for a
   * `release` rather than be handed a lease the server would queue invisibly. The first entry
   * naming a different GGUF stalls the pump until in-flight work drains, then swaps, so
   * same-model traffic queued behind a swap cannot starve it.
   */
  private async pump(role: Role): Promise<void> {
    const state = this.roleState(role)
    if (state.pumping || state.evicting) {
      return
    }
    state.pumping = true
    try {
      for (let front = state.queue[0]; ; front = state.queue[0]) {
        if (!front) {
          // Re-check the queue after a re-warm: a request arriving during the swap queues behind a running pump and would never be woken.
          if (await this.rewarmPinned(role, state)) {
            continue
          }
          this.leaveSlotQueue(role)
          return
        }
        if (state.activeModelId === front.modelId) {
          if (state.activeCount >= state.capacity) {
            // At the door, not the queue: the front waiter stays and the next `release` re-runs the pump.
            return
          }
          state.queue.shift()
          state.activeCount += 1
          this.tick += 1
          state.lastUsed = this.tick
          front.resolve(false)
          continue
        }
        if (state.activeCount > 0) {
          return
        }
        const grant = this.claimSlot(role, state)
        if (grant === 'wait') {
          return
        }
        const victimRole = grant.victim
        state.queue.shift()
        await this.admitAfterSwap(role, state, front, victimRole && this.roleState(victimRole))
        if (victimRole !== undefined) {
          this.runPump(victimRole)
        }
      }
    } finally {
      state.pumping = false
      // A drained role is only a victim once its pump has stopped, so the wake happens here, not at `release`.
      if (state.activeCount === 0 && this.slotWaiters[0] !== role) {
        this.wakeSlotWaiter()
      }
    }
  }

  /** Whether a role about to load may: one holding a slot always may; a slot-less one needs a free slot or an idle victim and must not overtake an earlier slot-waiter. */
  private claimSlot(role: Role, state: RoleState): 'wait' | { victim?: Role } {
    if (state.activeModelId !== null) {
      return {}
    }
    const [head] = this.slotWaiters
    const full = this.occupied() >= this.deps.slots
    const victim = full ? this.pickVictim(role) : undefined
    if ((head !== undefined && head !== role) || (full && victim === undefined)) {
      if (!this.slotWaiters.includes(role)) {
        this.slotWaiters.push(role)
      }
      return 'wait'
    }
    this.leaveSlotQueue(role)
    return { victim }
  }

  /** Swaps the resident to `front`'s GGUF and grants it the first slot; a failure rejects only `front`. With a `victim`, that idle role's model is unloaded instead, and the victim is forgotten even on failure since the unload may have happened. */
  private async admitAfterSwap(
    role: Role,
    state: RoleState,
    front: RoleWaiter,
    victim?: RoleState,
  ): Promise<void> {
    const from = victim ? victim.activeModelId : state.activeModelId
    state.claiming = state.activeModelId === null
    if (victim) {
      victim.evicting = true
    }
    try {
      await this.deps.swap(from, front.modelId)
    } catch (err) {
      front.reject(err)
      return
    } finally {
      state.claiming = false
      if (victim) {
        victim.activeModelId = null
        victim.capacity = Number.POSITIVE_INFINITY
        victim.evicting = false
      }
    }
    state.activeModelId = front.modelId
    state.capacity = this.deps.capacityFor(role, front.modelId)
    state.activeCount += 1
    this.tick += 1
    state.lastUsed = this.tick
    front.resolve(true)
  }
}
