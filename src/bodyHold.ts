/**
 * Budgets of bodies a door handler read and is still answering, per request.
 * The bytes stay alive (and are copied again for the forward) until the reply
 * is out, so the budget is held that long: `settleBodies` releases it when the
 * response finishes, its stream ends or is cancelled, or the client hangs up.
 */
const heldBodies = new WeakMap<Request, (() => void)[]>()

export function holdBody(req: Request, release: () => void): void {
  let once = false
  const releaseOnce = (): void => {
    if (!once) {
      once = true
      release()
    }
  }
  heldBodies.set(req, [...(heldBodies.get(req) ?? []), releaseOnce])
  req.signal.addEventListener('abort', releaseOnce, { once: true })
}

function releaseBodies(req: Request): void {
  for (const release of heldBodies.get(req) ?? []) {
    release()
  }
  heldBodies.delete(req)
}

/** Releases what `req`'s handler held once `res` is done; pass-through when it held nothing. */
export function settleBodies(req: Request, res: Response): Response {
  if (!heldBodies.has(req)) {
    return res
  }
  if (res.body === null) {
    releaseBodies(req)
    return res
  }
  const reader = res.body.getReader()
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const chunk = await reader.read()
        if (chunk.done) {
          releaseBodies(req)
          controller.close()
          return
        }
        controller.enqueue(chunk.value)
      } catch (err) {
        releaseBodies(req)
        controller.error(err)
      }
    },
    async cancel(reason) {
      releaseBodies(req)
      await reader.cancel(reason)
    },
  })
  return new Response(body, res)
}

/** A thrown or abandoned handler still gives its budget back. */
export function abandonBodies(req: Request): void {
  releaseBodies(req)
}
