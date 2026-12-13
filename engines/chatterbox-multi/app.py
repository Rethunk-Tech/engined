"""Chatterbox Multilingual behind the shared Chatterbox HTTP wrapper.

Everything but the checkpoint, its extra request parameters and its
generate() call lives in chatterbox_app.py, which engines/chatterbox-en
builds from too — the NDJSON /v1/tts contract, progress instrumentation,
sentence chunking and forced alignment are all defined there.
"""

from chatterbox.mtl_tts import ChatterboxMultilingualTTS
from chatterbox_app import DEVICE, TtsRequest, create_app

# Multilingual model, not the English-only ChatterboxTTS: same T3/S3Gen stack, so
# the shared module's progress instrumentation applies, but .generate() takes a
# REQUIRED `language_id`, which MultilingualTtsRequest defaults to "en".
model = ChatterboxMultilingualTTS.from_pretrained(device=DEVICE)
# chatterbox's own LLAMA_CONFIGS sets attn_implementation="sdpa", and the
# multilingual path is the only one that builds an AlignmentStreamAnalyzer --
# which sets output_attentions=True to read the alignment heads. transformers 5
# raises ValueError on that pairing instead of falling back, so every synthesis
# dies after the model loads; eager is what that analyzer's hooks require.
model.t3.tfmr.set_attn_implementation("eager")
DEFAULT_LANGUAGE = "en"

# ChatterboxMultilingualTTS.generate() defaults this to 2.0, which is high
# enough to push T3 into repeating tokens: sampling then ends only when the
# library's alignment analyzer force-stops it ("forcing EOS token ...
# token_repetition=True"), and how many steps that takes is what makes the
# duration erratic.
#
# The pathology is short input only: a long phrase has enough content to reach a
# natural stop before repetition sets in, while a short one at 2.0 varies in
# duration by an order of magnitude. 1.5 rather than T3.inference's own 1.2
# because it fixes the short-phrase tail while leaving the long phrase, the
# control, close to what 2.0 produced for the already-approved voice.
DEFAULT_REPETITION_PENALTY = 1.5


class MultilingualTtsRequest(TtsRequest):
    # ISO 639-1 code from chatterbox.mtl_tts.SUPPORTED_LANGUAGES (en, es, fr,
    # de, ja, zh, ...) — an unsupported code surfaces as a normal phase:"error"
    # event, same as any other generate() failure.
    language: str | None = None
    # Per-request because the right value is voice-dependent: a narration voice
    # can want a different setting from a short spoken reply.
    repetition_penalty: float | None = None


def _generate(text: str, audio_prompt: str | None, req: MultilingualTtsRequest):
    return model.generate(
        text,
        req.language or DEFAULT_LANGUAGE,
        audio_prompt_path=audio_prompt,
        repetition_penalty=(
            req.repetition_penalty
            if req.repetition_penalty is not None
            else DEFAULT_REPETITION_PENALTY
        ),
    )


app = create_app(model, _generate, MultilingualTtsRequest)
