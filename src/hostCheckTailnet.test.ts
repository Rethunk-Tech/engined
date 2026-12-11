/**
 * The tailnet half of the `Host` allowlist. Its own file because the probe's
 * cache is module state: a previous test in a shared file would have warmed
 * it, and what this proves is what the first request after boot sees.
 */
import { expect, test } from 'bun:test'

/**
 * The unit can boot before `tailscale` is up, so a probe that found nothing is
 * not this machine's final set of names. An injected probe answers first
 * missing, then working, while a fresh module gives this test its own cache.
 */
test('a tailnet name that appears after a failed probe is allowed on a later request', async () => {
  const { isAllowedHost } = await import(`./hostCheck.ts?retry=${crypto.randomUUID()}`)
  const realNow = Date.now
  let probes = 0
  const probe = async () => {
    probes += 1
    return probes === 1 ? undefined : 'box.tailnet-1234.ts.net'
  }
  let clock = realNow()
  Date.now = () => clock

  try {
    const tailnet = 'box.tailnet-1234.ts.net'
    expect(await isAllowedHost(tailnet, [], probe)).toBe(false)
    expect(probes).toBe(1)

    // Before the cooldown a missing name is not re-probed: a hostile `Host`
    // must not buy a `tailscale` spawn per request.
    clock += 1000
    expect(isAllowedHost(tailnet, [], probe)).toBe(false)
    expect(probes).toBe(1)

    clock += 60_000
    expect(isAllowedHost(tailnet, [], probe)).toBe(false)
    await Promise.resolve()
    await Promise.resolve()
    expect(isAllowedHost(tailnet, [], probe)).toBe(true)
    expect(probes).toBe(2)
  } finally {
    Date.now = realNow
  }
})
