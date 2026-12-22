"""Azure as an opt-in speech engine: parsing, fallback to Whisper, and keeping the key secret.
No network: azure_asr._send is always replaced."""

import http.client
import io
import json
import logging
import urllib.error

import numpy as np
import pytest

from ultraai import azure_asr, config, transcribe, worker

KEY = "FAKEKEY0123456789"
ENDPOINT = "https://westeurope.api.cognitive.microsoft.com"
AZURE = "mai-transcribe-2.5"
WAVE = np.zeros(16000, dtype=np.float32)


def _answer(words=("Hello", "world"), locale="en-US", dur=300):
    return {"phrases": [{"locale": locale, "text": " ".join(words), "confidence": 0, "words": [
        {"text": w, "offsetMilliseconds": 1000 + 500 * i, "durationMilliseconds": dur}
        for i, w in enumerate(words)]}]}


def _http(code):
    return urllib.error.HTTPError(ENDPOINT, code, "no", {}, io.BytesIO(b"body " + KEY.encode()))


@pytest.fixture
def azure(monkeypatch, tmp_path):
    """asr_model = Azure with a key; ``replies`` are returned/raised in order, ``sent`` = requests."""
    pytest.importorskip("soundfile")

    class State:
        replies, sent, whisper = [], [], []
        vocals = tmp_path / "vocals.wav"

        def hear(self, lang="en"):
            return [w.text for s in transcribe.transcribe(self.vocals, lang, wave=WAVE) for w in s.words]

    st = State()
    st.replies, st.sent, st.whisper = [], [], []

    def send(req):
        st.sent.append(req)
        r = st.replies.pop(0)
        if isinstance(r, Exception):
            raise r
        return r if isinstance(r, bytes) else json.dumps(r).encode()

    class Whisper:
        def transcribe(self, wav, **kw):
            st.whisper.append(kw)
            from types import SimpleNamespace as N
            return [N(start=0, end=1, text="local", words=[N(start=0, end=1, word="local", probability=0.9)])], None

    monkeypatch.setattr(azure_asr, "_send", send)
    monkeypatch.setattr(azure_asr, "_sleep", lambda s: None)
    monkeypatch.setattr(transcribe, "_model", lambda name: Whisper())
    monkeypatch.setattr(transcribe, "_azure_failed", {})
    monkeypatch.setenv("ULTRAAI_ASR_MODEL", AZURE)
    monkeypatch.setenv("ULTRAAI_AZURE_KEY", KEY)
    monkeypatch.setenv("ULTRAAI_AZURE_ENDPOINT", ENDPOINT + "/")
    return st


def test_off_by_default():
    assert not azure_asr.is_azure(config.get("asr_model"))
    assert config.get("azure_key") == config.get("azure_endpoint") == ""


def test_transcript_is_used_and_cached(azure):
    azure.replies = [_answer()]
    assert azure.hear() == ["Hello", "world"]
    assert transcribe.last_model == AZURE
    assert azure.hear() == ["Hello", "world"]
    assert len(azure.sent) == 1 and not azure.whisper
    req = azure.sent[0]
    assert req.full_url == ENDPOINT + azure_asr.API_PATH
    assert KEY not in req.full_url and KEY.encode() not in req.data
    assert b"fLaC" in req.data and b"vocals" not in req.data  # no file or song name leaves the machine


def test_parse_times_and_stretched_words():
    seg = azure_asr.parse(_answer(dur=9000), "en")[0]
    assert seg["words"][0] == [1.0, 1.0 + azure_asr.MAX_WORD_S, "Hello", 1.0]


@pytest.mark.parametrize("code", [401, 402, 403])
def test_refused_key_falls_back_and_is_not_retried_for_other_songs(azure, code, caplog, tmp_path):
    azure.replies = [_http(code)]
    with caplog.at_level(logging.DEBUG):
        assert azure.hear() == ["local"]
        azure.vocals = tmp_path / "other.wav"
        assert azure.hear() == ["local"]
    assert len(azure.sent) == 1 and transcribe.last_model == transcribe.DEFAULT_MODEL
    assert "using local Whisper" in caplog.text and KEY not in caplog.text


def test_overload_is_retried(azure):
    azure.replies = [_http(429), _http(503), _answer()]
    assert azure.hear() == ["Hello", "world"]


@pytest.mark.parametrize("reply", [_http(500), TimeoutError(), http.client.IncompleteRead(b"{"), b"<html>", b"[]", {"phrases": [{"words": [{"text": "x"}]}]}])
def test_broken_answers_fall_back(azure, reply):
    azure.replies = [reply] * 3
    assert azure.hear() == ["local"]
    assert not list(azure.vocals.parent.glob(f"*{AZURE}*"))  # a later run may try again


@pytest.mark.parametrize("reply", [{"phrases": []}, _answer(locale="pl-PL")])
def test_unusable_transcript_falls_back_and_is_paid_only_once(azure, reply, monkeypatch):
    azure.replies = [reply]
    assert azure.hear("de") == ["local"]
    monkeypatch.setattr(transcribe, "_azure_failed", {})  # a new process
    assert azure.hear("de") == ["local"]
    assert len(azure.sent) == 1


def test_language_check():
    azure_asr.parse(_answer(locale="nb-NO"), "no")
    azure_asr.parse(_answer(locale=""), "de")
    azure_asr.parse(_answer(locale="pl-PL"), None)


@pytest.mark.parametrize("name", ["ULTRAAI_AZURE_KEY", "ULTRAAI_AZURE_ENDPOINT"])
def test_nothing_is_sent_without_key_or_endpoint(azure, monkeypatch, name):
    monkeypatch.delenv(name)
    assert azure.hear() == ["local"] and not azure.sent


@pytest.mark.parametrize("bad", [
    "http://westeurope.api.cognitive.microsoft.com", "https://evil.example", "https://cognitive.microsoft.com.evil.example",
    "https://evilcognitive.microsoft.com", "https://a.cognitive.microsoft.com@evil.example",
    "https://evil.example/.cognitive.microsoft.com", "https://a.cognitive.microsoft.com:99999", ""])
def test_key_only_goes_to_azure_hosts(bad):
    with pytest.raises(ValueError):
        azure_asr.check_endpoint(bad)


def test_redirects_are_not_followed():
    assert azure_asr._NoRedirect().redirect_request(None, None, 302, "", {}, "https://evil.example") is None


def test_worker_takes_the_key_and_deletes_the_file(tmp_path, monkeypatch):
    for k in ("ASR_MODEL", "AZURE_KEY", "AZURE_ENDPOINT"):
        monkeypatch.setenv(f"ULTRAAI_{k}", "before")  # so monkeypatch restores what the worker sets
    f = tmp_path / worker.SECRET_FILE
    f.write_text(KEY, encoding="utf-8")
    worker.load_secret(tmp_path)
    worker.apply_options({"asr": "azure", "azure_endpoint": ENDPOINT})
    assert not f.exists()
    assert (config.get("azure_key"), config.get("azure_endpoint"), config.get("asr_model")) == (KEY, ENDPOINT, AZURE)
    assert "ULTRAAI_AZURE_KEY" not in worker.subprocess_env()
    worker.load_secret(tmp_path)  # no file: nothing happens


# ------------------------------------------------------------------ Studio
@pytest.fixture
def studio(tmp_path, monkeypatch):
    pytest.importorskip("fastapi")
    from fastapi.testclient import TestClient

    from ultraai.studio.app import create_app
    from ultraai.studio.config import Settings

    monkeypatch.setenv("APPDATA", str(tmp_path / "cfg"))
    monkeypatch.setenv("XDG_CONFIG_HOME", str(tmp_path / "cfg"))
    settings = Settings(library=str(tmp_path / "lib"), processor="local")
    app = create_app(settings, start_queue=False, token="t", port=8766)
    c = TestClient(app, base_url="http://127.0.0.1:8766", headers={"x-ultraai": "t"})
    c.settings, c.lib = settings, app.state.lib
    return c


ON = {"asr_engine": "azure", "azure_endpoint": ENDPOINT, "azure_key": KEY}


def test_settings_never_return_or_log_the_key(studio, caplog):
    from ultraai.studio.config import azure_key_path, config_dir

    assert studio.get("/api/settings").json()["asr_engine"] == "whisper"
    with caplog.at_level(1):
        assert studio.put("/api/settings", json=ON).status_code == 200
    r = studio.get("/api/settings")
    assert r.json()["azure_key_set"] is True and KEY not in r.text and KEY not in caplog.text
    assert KEY not in (config_dir() / "studio.json").read_text(encoding="utf-8")
    assert azure_key_path().read_text(encoding="utf-8") == KEY
    # saving again without a key keeps it; an empty one removes it
    assert studio.put("/api/settings", json={"asr_engine": "azure", "azure_endpoint": ENDPOINT}).status_code == 200
    assert azure_key_path().exists()
    assert studio.put("/api/settings", json={"asr_engine": "whisper", "azure_key": ""}).status_code == 200
    assert not azure_key_path().exists()


@pytest.mark.parametrize("change", [{"azure_key": ""}, {"azure_endpoint": ""}, {"azure_endpoint": "https://evil.example"},
                                    {"azure_key": "a\nb"}, {"azure_key": 5}, {"asr_engine": "other"}])
def test_settings_refuse_incomplete_azure(studio, change):
    r = studio.put("/api/settings", json={**ON, **change})
    assert r.status_code == 400
    assert studio.settings.asr_engine == "whisper" and not studio.get("/api/settings").json()["azure_key_set"]


def _song(studio):
    st = studio.lib.create("A", "B")
    (studio.lib.folder(st.id) / "a.wav").write_bytes(b"RIFF")
    studio.lib.update(st.id, audio="a.wav")
    return st.id


def test_job_json_has_the_engine_but_not_the_key(studio):
    from ultraai.studio.app import make_processor

    sid = _song(studio)
    assert "asr" not in make_processor(studio.settings, studio.lib).job_spec(sid, "j")
    studio.put("/api/settings", json=ON)
    spec = make_processor(studio.settings, studio.lib).job_spec(sid, "j")
    assert spec["asr"] == "azure" and spec["azure_endpoint"] == ENDPOINT and KEY not in json.dumps(spec)


def test_ssh_upload_puts_the_key_in_a_private_folder(studio, monkeypatch):
    from ultraai.studio.processors import SshProcessor

    done = []

    class T:
        def run(self, cmd, timeout=0):
            done.append(cmd)
            return ""

        def put(self, local, remote):
            done.append((remote.rsplit("/", 1)[1], local.read_text(errors="replace")))

        def get_dir(self, remote, local):
            (local / "out").mkdir()

    p = SshProcessor(studio.lib, T(), azure=(ENDPOINT, KEY))
    p.start_template = "START {id}"
    monkeypatch.setattr(p, "_follow", lambda *a: {"state": "needs_lyrics"})
    p.process(_song(studio))
    names = [d if isinstance(d, str) else d[0] for d in done]
    chmod = next(i for i, n in enumerate(names) if n.startswith("chmod 700"))
    start = next(i for i, n in enumerate(names) if n.startswith("START"))
    assert chmod < names.index("azure.key") < start
    assert ("azure.key", KEY) in done
    assert not any(KEY in d for d in done if isinstance(d, str))
