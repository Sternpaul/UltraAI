"""Optional cloud speech recognition: Azure Speech with Microsoft's MAI-Transcribe models.

Off unless the user picks it and supplies their *own* key and endpoint (Studio settings, or
ULTRAAI_ASR_MODEL / ULTRAAI_AZURE_KEY / ULTRAAI_AZURE_ENDPOINT).  It uploads the separated
vocals to that Azure resource.  ``transcribe.transcribe`` falls back to the local Whisper
model whenever this module raises :class:`AzureError`.

The key is a secret: it is only ever sent as a request header to a Microsoft host, never
logged and never part of an error message.
"""

from __future__ import annotations

import http.client
import json
import time
import urllib.error
import urllib.request
import uuid
from collections import Counter
from urllib.parse import urlsplit

# option value (also part of the cache file name) -> model name in the API
MODELS = {"mai-transcribe-2.5": "MAI-Transcribe-2.5"}
DEFAULT_MODEL = "mai-transcribe-2.5"

API_PATH = "/speechtotext/transcriptions:transcribe?api-version=2025-10-15"
HOSTS = (".cognitive.microsoft.com", ".cognitiveservices.azure.com", ".services.ai.azure.com")
TIMEOUT_S = 180
RETRIES = 2                # extra tries after a rate limit / overload
RETRY_WAIT_S = 5.0
MAX_WORD_S = 4.0           # longer words are ends stretched over music, not singing
MIN_LANGUAGE_SHARE = 0.5   # fewer words than this in the song's language: it misheard the song

SAME_LANGUAGE = {"nb": "no", "nn": "no", "fil": "tl", "yue": "zh", "cmn": "zh"}

_sleep = time.sleep        # seam for tests


class AzureError(RuntimeError):
    """No usable transcript from Azure.  ``permanent``: every other song would fail the same way."""

    def __init__(self, message: str, permanent: bool = False):
        super().__init__(message)
        self.permanent = permanent


class UnusableTranscript(AzureError):
    """Azure answered, but heard nothing or the wrong language: asking again would only cost money."""


def is_azure(model: str | None) -> bool:
    return (model or "").lower() in MODELS


def check_endpoint(endpoint: str) -> str:
    """The endpoint without path or trailing slash; ValueError unless it is an https Azure host
    (the key must never be sent anywhere else)."""
    try:
        u = urlsplit((endpoint or "").strip())
        host, port = (u.hostname or "").lower(), u.port
    except ValueError:
        raise ValueError("the Azure endpoint is not a valid address") from None
    if u.scheme != "https" or not host.endswith(HOSTS) or port not in (None, 443) or u.username or u.password:
        raise ValueError("the Azure endpoint must look like https://<region>.api.cognitive.microsoft.com "
                         "or https://<name>.cognitiveservices.azure.com")
    return f"https://{host}"


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    """A redirect would carry the key to another host."""

    def redirect_request(self, *args, **kw):
        return None


def _send(req: urllib.request.Request) -> bytes:
    with urllib.request.build_opener(_NoRedirect).open(req, timeout=TIMEOUT_S) as r:
        return r.read()


def _flac(wave) -> bytes:
    import io

    import soundfile as sf

    buf = io.BytesIO()
    sf.write(buf, wave, 16000, format="FLAC", subtype="PCM_16")
    return buf.getvalue()


def _form(definition: dict, audio: bytes) -> tuple[bytes, str]:
    b = uuid.uuid4().hex
    head = (f'--{b}\r\nContent-Disposition: form-data; name="definition"\r\n\r\n{json.dumps(definition)}\r\n'
            f'--{b}\r\nContent-Disposition: form-data; name="audio"; filename="audio.flac"\r\n'
            f'Content-Type: audio/flac\r\n\r\n').encode()
    return head + audio + f"\r\n--{b}--\r\n".encode(), f"multipart/form-data; boundary={b}"


def request(wave, model: str, key: str, endpoint: str) -> dict:
    """The raw answer for 16 kHz mono samples; AzureError on any failure."""
    key = (key or "").strip()
    if not key or not (endpoint or "").strip():
        raise AzureError("no Azure key or endpoint is set", permanent=True)
    if not key.isascii() or not key.isprintable():
        raise AzureError("the Azure key contains invalid characters", permanent=True)
    try:
        base = check_endpoint(endpoint)
    except ValueError as exc:
        raise AzureError(str(exc), permanent=True) from None
    definition = {"enhancedMode": {"enabled": True, "model": MODELS[model.lower()],
                                   "modelOptions": {"timestamps": "word"}}}
    body, ctype = _form(definition, _flac(wave))
    for attempt in range(RETRIES + 1):
        req = urllib.request.Request(base + API_PATH, body, {"Ocp-Apim-Subscription-Key": key,
                                                             "Content-Type": ctype}, method="POST")
        try:
            answer = json.loads(_send(req))
            if not isinstance(answer, dict):
                raise ValueError("not an object")
            return answer
        except urllib.error.HTTPError as exc:
            exc.close()
            if exc.code in (401, 402, 403):
                raise AzureError(f"Azure refused the key or its credit is used up (HTTP {exc.code})",
                                 permanent=True) from None
            if exc.code not in (429, 502, 503, 504) or attempt == RETRIES:
                raise AzureError(f"Azure answered HTTP {exc.code}") from None
        except ValueError:
            raise AzureError("Azure sent an unreadable answer") from None
        except (OSError, http.client.HTTPException) as exc:  # URLError, timeouts, resets, cut-off answers
            if attempt == RETRIES:
                raise AzureError(f"Azure is not reachable ({type(exc).__name__})") from None
        _sleep(RETRY_WAIT_S * (attempt + 1))
    raise AssertionError("unreachable")


def parse(answer: dict, language: str | None = None) -> list[dict]:
    """Segments in transcribe.py's cache format; AzureError when the transcript is unusable."""
    segs, langs = [], Counter()
    try:
        for p in answer.get("phrases") or []:
            words = []
            for w in p.get("words") or []:
                text = (w.get("text") or "").strip()
                if not text:
                    continue
                start = w["offsetMilliseconds"] / 1000
                # Azure reports no word confidence (always 0): 1.0 = "heard", like a typical Whisper word
                words.append([start, start + min(w.get("durationMilliseconds", 300) / 1000, MAX_WORD_S), text, 1.0])
            if words:
                segs.append({"start": words[0][0], "end": words[-1][1], "text": (p.get("text") or "").strip()
                             or " ".join(w[2] for w in words), "words": words})
                code = (p.get("locale") or "").split("-")[0].lower()
                langs[SAME_LANGUAGE.get(code, code)] += len(words)
    except (AttributeError, KeyError, TypeError):
        raise AzureError("Azure sent an unreadable answer") from None
    if not segs:
        raise UnusableTranscript("Azure heard no words")
    known = sum(n for code, n in langs.items() if code)
    if language and known and langs[language.lower()] / known < MIN_LANGUAGE_SHARE:
        raise UnusableTranscript(f"Azure heard the wrong language "
                                 f"({langs.most_common(1)[0][0]} instead of {language})")
    return segs


def transcribe(wave, language: str | None, model: str, key: str, endpoint: str) -> list[dict]:
    return parse(request(wave, model, key, endpoint), language)
