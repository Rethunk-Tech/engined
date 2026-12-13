# Tuning (llama)

Why `engines/llama/spec.toml` and `config.example.toml` ship the values they do.
Measured on AMD Strix Halo, Vulkan/RADV, `q8_0` K/V, with Ornith-1.5-35B-A3B MTPv2;
re-measure before copying them to other hardware.

## Speculative decoding

`engines/llama/spec.toml` passes `--spec-type draft-mtp` for any catalog model
marked `mtp`. The head lives inside the GGUF, and llama.cpp infers a speculative
type only from a _separate_ draft model, so it must be named. Naming it on a
headless GGUF is fatal (`model doesn't contain MTP layers`, exit 1), so the flags
follow the model.

**`spec-draft-p-min = 0.1`.** The payoff tracks draft acceptance, a property of the
output shape: ~83% on prose, ~98% on structured output. A high `p-min` loses
because the draft is computed before the gate reads it, so the threshold only
decides whether finished work is used. At `0.1` prose breaks even and structured
output gains ~26% (~67 against ~53 tok/s). Prompt processing is unaffected;
speculation is decode-side.

**`spec-draft-n-max = 1`.** Decode falls monotonically as acceptance falls, so
raising `n-max` past 1 is a loss (n=12 collapses to about a third).

## Quoting decode numbers

**Burst figures are not sustained figures.** Acceptance decays with generation
length and decode tracks it: ~62.6 tok/s over 32 generated tokens, ~54 over 128 and
512. Quote ~54 tok/s for anything that generates a paragraph, and never compare a
32-token number with a 512-token one.

**Do not reason from file size.** Decode on a sparse MoE tracks the _active_ bytes
per token, not the GGUF size: a 33% smaller file was only ~11% faster, because only 8
of 256 experts are read per token.

## Parallel slots

`parallel = -1` is llama.cpp's auto: 4 slots sharing one unified 32768-token
context pool (not four windows). `-np 1 -kvu` decodes ~8% faster, and `-np 2` and
above halve `ctx-size` per slot by turning off `kv_unified`, which is not worth that
footgun.

The door's admission cap follows the auto: a role whose merged `parallel` is `-1`,
`0` or unset is admitted four at a time rather than uncapped, so the queue forms at
the door where it is visible. The four is asserted against the child's own
`/props?model=<id>` `total_slots` by `test/local/llama.test.ts`, on the embed route
whose `parallel` is left at the engine's `-1`. A `LLAMA_COMMIT` bump re-runs that
assertion; a moved auto would otherwise silently desynchronise the two.

## Cache-aware slot placement

Without placement, llama's cross-request LRU lets a client's small side requests
(10-276 tokens) land on the slot holding a long cached prompt and overwrite it, so
the next long request re-prefills everything (~31k tokens, ~50 s). llama-server's
host-RAM prompt cache (`--cache-idle-slots`) does not restore on this hybrid model,
so placement is the fix, not a bigger buffer.

Placement applies to any local llama route whose merged `parallel` is an integer
`>= 2` (`src/llamaSlots.ts`, driven from `LlamaRouter.proxy` in `src/llama.ts`):

| Rule             | Behaviour                                                                                                                           |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| Slot classes     | The first `ceil(parallel / 2)` slot ids are LONG, the rest SHORT                                                                    |
| Sizing           | Prompt tokens (vocab-only tokenizer, `src/bpeTokenize.ts`, `src/tokenizeRoute.ts`) `>= slot_long_threshold` (default 4096) is LONG  |
| LONG request     | The idle long slot whose prefix fingerprint (hash of its first 2048 token ids) matches, else the least recently used idle long slot |
| SHORT request    | A short slot, least recently used idle first                                                                                        |
| Nothing idle     | No `id_slot` is sent; llama-server picks                                                                                            |
| Caller `id_slot` | Forwarded untouched                                                                                                                 |

`GET /slots` reports nothing about what a slot has cached, so the table is engined's
own bookkeeping of what it last placed, not the child's occupancy. It is
memory-resident per `(engine, model)` and does not survive a config reload that
recreates the container.

## Reusing a cached prompt on a hybrid model

Ornith is hybrid (recurrent plus attention): llama-server resumes a cached prompt
only at a message boundary, so a prompt that differs inside a message is recomputed
from that message's start. One 31k-token user message changed at 85% reuses nothing
(52 s prefill); the same text as 64 messages reuses ~26k tokens (11 s).

`split_messages = true` on a route makes the door do this for every caller: user
messages over 8000 characters are cut into ~2000-character user messages at blank
lines and closing tags, never inside a code fence or JSON value, with the same cut
points for the same prefix (`src/promptSplit.ts`). It is on for the shipped ornith
route and off by default; consumers need no splitter of their own.

`--checkpoint-min-step 1024` reuses no more than the default, and `--cache-idle-slots`
with the default `--cache-ram` never restores anything on this model. Neither is set.

## Backend

The PrismML fork decodes ornith faster than a mainline-based build, and Vulkan
decodes faster than ROCm (~69 against ~54 tok/s) with ROCm's better prefill not
paying for it.
