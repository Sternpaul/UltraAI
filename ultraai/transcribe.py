"""Speech recognition on the separated vocals (Whisper via faster-whisper), cached.

Optionally Azure listens instead (azure_asr.py, the user's own key); Whisper is the fallback.

Used to check *what is actually sung* (repeats, missing or extra lines) before trusting
downloaded lyrics.  The transcript's spelling is not trusted; its structure and rough
timing are.
"""

from __future__ import annotations

import json
import logging
from dataclasses import dataclass
from pathlib import Path

from . import azure_asr

log = logging.getLogger(__name__)

DEFAULT_MODEL = "large-v3-turbo"


@dataclass
class AsrWord:
    start: float
    end: float
    text: str
    prob: float


@dataclass
class AsrSegment:
    start: float
    end: float
    text: str
    words: list[AsrWord]


_models: dict[str, object] = {}
last_model = ""                     # the model behind the latest transcript (after any fallback)
_azure_failed: dict[str, str] = {}  # cache file ("" = every song) -> reason; do not ask again in this process


def _model(name: str):
    if name not in _models:
        from faster_whisper import WhisperModel

        from .pitch import device

        dev = device()  # a CUDA GPU makes Whisper ~10x faster
        _models[name] = WhisperModel(name, device=dev, compute_type="float16" if dev == "cuda" else "int8",
                                     cpu_threads=4)
    return _models[name]


def transcribe(vocals_16k: Path, language: str | None, model: str | None = None,
               wave=None) -> list[AsrSegment]:
    """Transcribe 16 kHz mono vocals (file, or ``wave`` samples); result cached next to the file.

    ``model`` defaults to the ``asr_model`` option (ULTRAAI_ASR_MODEL, default large-v3-turbo).
    An Azure model that cannot deliver is replaced by the local default model."""
    global last_model
    if model is None:
        from . import config

        model = config.get("asr_model") or DEFAULT_MODEL
    if language in (None, "", "xx"):
        language = None
    if azure_asr.is_azure(model):
        raw = _azure(vocals_16k, language, model.lower(), wave)
        if raw is not None:
            last_model = model.lower()
            return _segments(raw)
        model = DEFAULT_MODEL
    last_model = model
    cache = _cache_file(vocals_16k, model, language)
    raw = _read_cache(cache)
    if raw is None:
        wav = _samples(vocals_16k, wave)
        # pass samples directly: faster-whisper's own decoder breaks with newer PyAV
        segs, _ = _model(model).transcribe(
            wav, language=language, word_timestamps=True, vad_filter=True,
            condition_on_previous_text=False, beam_size=5)
        raw = [{"start": s.start, "end": s.end, "text": s.text.strip(),
                "words": [[w.start, w.end, w.word.strip(), w.probability] for w in (s.words or [])]}
               for s in segs]
        cache.write_text(json.dumps(raw, ensure_ascii=False), encoding="utf-8")
    return _segments(raw)


def _azure(vocals_16k: Path, language: str | None, model: str, wave) -> list[dict] | None:
    """Azure's transcript (cached like Whisper's), or None: use Whisper."""
    cache = _cache_file(vocals_16k, model, language)
    raw = _read_cache(cache)
    if raw:
        return raw
    if raw is not None:  # cached as unusable: do not pay for the same answer again
        log.info("Azure could not transcribe this song earlier; using local Whisper")
        return None
    if "" in _azure_failed or str(cache) in _azure_failed:
        return None
    from . import config

    try:
        raw = azure_asr.transcribe(_samples(vocals_16k, wave), language, model,
                                   config.get("azure_key"), config.get("azure_endpoint"))
    except azure_asr.AzureError as exc:
        _azure_failed["" if exc.permanent else str(cache)] = str(exc)
        log.warning("%s; using local Whisper instead", exc)
        if isinstance(exc, azure_asr.UnusableTranscript):
            cache.write_text("[]", encoding="utf-8")
        return None
    cache.write_text(json.dumps(raw, ensure_ascii=False), encoding="utf-8")
    return raw


def _cache_file(vocals_16k: Path, model: str, language: str | None) -> Path:
    return vocals_16k.with_name(f"{vocals_16k.stem}.asr-{model}-{language or 'auto'}.json")


def _read_cache(cache: Path) -> list[dict] | None:
    if not cache.exists():
        return None
    try:
        raw = json.loads(cache.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        raw = None
    if not isinstance(raw, list):
        log.warning("ignoring unreadable ASR cache %s; re-transcribing", cache.name)
        return None
    return raw


def _samples(vocals_16k: Path, wave):
    import numpy as np

    if wave is None:
        import soundfile as sf

        wave, sr = sf.read(str(vocals_16k), dtype="float32")
        assert sr == 16000, sr
    return np.asarray(wave, dtype=np.float32)


def _segments(raw: list[dict]) -> list[AsrSegment]:
    return [AsrSegment(s["start"], s["end"], s["text"], [AsrWord(*w) for w in s["words"]]) for s in raw]
