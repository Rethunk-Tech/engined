import { expect, test } from 'bun:test'
import { createAuth, SESSION_COOKIE, SESSION_IDLE_MS } from './configsvcAuth.ts'

test('login sweeps idle sessions before minting a new one', async () => {
  const clock = { now: 1_000_000 }
  const auth = createAuth({
    passwordHash: await Bun.password.hash('right', {
      algorithm: 'argon2id',
      memoryCost: 8,
      timeCost: 1,
    }),
    now: () => clock.now,
  })
  const secret = 'right'
  const stale = await auth.login(secret, 'a')
  expect(typeof stale).toBe('string')
  clock.now += SESSION_IDLE_MS + 1
  const fresh = await auth.login(secret, 'a')
  expect(typeof fresh).toBe('string')
  expect(auth.authorize(`${SESSION_COOKIE}=${stale}`)).toBe(false)
  expect(auth.authorize(`${SESSION_COOKIE}=${fresh}`)).toBe(true)
})

test('the minted token stays good for every login', async () => {
  const auth = createAuth({})
  const secret = auth.token as string
  expect(typeof (await auth.login(secret, 'a'))).toBe('string')
  expect(typeof (await auth.login(secret, 'b'))).toBe('string')
})

test('wrong tokens from loopback never lock the operator out', async () => {
  const auth = createAuth({})
  for (let i = 0; i < 10; i++) {
    expect(await auth.login('nope', '127.0.0.1')).toBeUndefined()
  }
  expect(typeof (await auth.login(auth.token as string, '127.0.0.1'))).toBe('string')
})

test("a success whose own strike was already swept does not delete another client's strike", async () => {
  // The successful attempt records `at` before the slow hash and removes it
  // after. A sweep landing in that window drops `at`, and `indexOf` then
  // answers -1 -- which must remove nothing, not the last entry, which is a
  // concurrent wrong guess's strike.
  const clock = { now: 1_000_000 }
  const auth = createAuth({
    passwordHash: await Bun.password.hash('right', {
      algorithm: 'argon2id',
      memoryCost: 8,
      timeCost: 1,
    }),
    now: () => clock.now,
  })

  const succeeded = auth.login('right', 'c')
  clock.now += 60_000 + 1
  const wrong = auth.login('wrong', 'c')
  expect(typeof (await succeeded)).toBe('string')
  expect(await wrong).toBeUndefined()

  // The wrong guess's strike survived: four more guesses reach the limit on
  // the fifth, which is exactly `MAX_FAILURES` counting it.
  for (let i = 0; i < 4; i++) {
    expect(await auth.login('wrong', 'c')).toBeUndefined()
  }
  expect(await auth.login('wrong', 'c')).toBe('limited')
})

test('concurrent wrong passwords are limited before the hash checks finish', async () => {
  const auth = createAuth({
    passwordHash: await Bun.password.hash('right', {
      algorithm: 'argon2id',
      memoryCost: 8,
      timeCost: 1,
    }),
  })
  const results = await Promise.all(Array.from({ length: 20 }, () => auth.login('wrong', 'c')))
  expect(results.filter((r) => r === 'limited').length).toBe(15)
  expect(typeof (await auth.login('right', 'other'))).toBe('string')
})
