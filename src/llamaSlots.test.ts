import { describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { bpeTokenIds } from './bpeTokenize.ts'
import { loadBpeVocab } from './bpeVocab.ts'
import { classifyPrompt } from './llamaSlots.ts'
import { makeTestRoot, writeGgufFixture } from './test-support.ts'

const TEST_ROOT = makeTestRoot('engined-llama-slots-test-')

/** A two-token gpt2 vocab with no merges: one token per character, so token counts equal character counts. */
function tinyAbGguf(prefix: string): string {
  const path = join(TEST_ROOT, `${prefix}-${Math.random().toString(36).slice(2)}.gguf`)
  writeGgufFixture(path, {
    'general.architecture': 'qwen3',
    'tokenizer.ggml.model': 'gpt2',
    'tokenizer.ggml.pre': 'gpt2',
    'tokenizer.ggml.tokens': ['a', 'b'],
    'tokenizer.ggml.merges': [],
  })
  return path
}

describe('classifyPrompt', () => {
  test('a long prompt classifies the same as a full tokenize', async () => {
    const path = tinyAbGguf('tiny')
    const threshold = 256
    const text = 'a'.repeat(3000)
    const classified = await classifyPrompt(path, text, threshold)
    const ids = bpeTokenIds(await loadBpeVocab(path), text)
    expect(classified.sizeClass).toBe(ids.length >= threshold ? 'long' : 'short')
    expect(classified.fingerprint).toBe(
      createHash('sha256').update(ids.slice(0, 2048).join(',')).digest('hex'),
    )
  })

  test('a repeated long prefix reuses its tokenization and a changed prefix does not', async () => {
    const path = tinyAbGguf('memo')
    const head = 'a'.repeat(20_000)
    const first = await classifyPrompt(path, `${head}b`, 256)
    const again = await classifyPrompt(path, `${head}bbb`, 256)
    expect(again).toEqual(first)
    const changed = await classifyPrompt(path, `b${head.slice(1)}b`, 256)
    expect(changed.fingerprint).not.toBe(first.fingerprint)
  })

  test('a token-poor prefix does not tokenize the rest of a long prompt', async () => {
    const path = join(TEST_ROOT, `sparse-${Math.random().toString(36).slice(2)}.gguf`)
    const bTokens = ['b']
    const merges: string[] = []
    let chunk = 'b'
    for (let i = 0; i < 12; i++) {
      merges.push(`${chunk} ${chunk}`)
      chunk += chunk
      bTokens.push(chunk)
    }
    writeGgufFixture(path, {
      'general.architecture': 'qwen3',
      'tokenizer.ggml.model': 'gpt2',
      'tokenizer.ggml.pre': 'gpt2',
      'tokenizer.ggml.tokens': [...bTokens, 'a'],
      'tokenizer.ggml.merges': merges,
    })
    const text = `${'b'.repeat(3000)}${'a'.repeat(5_000_000)}`
    const classified = await classifyPrompt(path, text, 256)
    // Tokenizing all 5 MB would count millions of tokens; the prefix stops near 13k.
    expect(classified.tokens).toBeLessThan(100_000)
    expect(classified.sizeClass).toBe('long')
    expect(classified.fingerprint).toBeDefined()
  })

  // Run-length cost is bounded by the rank-lookup count test in bpeTokenize.test.ts.
  test('a megabyte of spaces still classifies', async () => {
    const path = tinyAbGguf('spaces')
    const classified = await classifyPrompt(path, ' '.repeat(1024 * 1024), 256)
    expect(classified.sizeClass).toBe('long')
  })
})
