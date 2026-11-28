"""Where songs are processed: on this machine, or on a server over SSH.

Both build the same job folder (job.json + audio), run ``ultraai process`` on it and bring
back ``out/``.  The SSH processor uses the system ``ssh``/``scp`` (Windows ships OpenSSH), so
your existing keys and ~/.ssh/config apply.  Remote jobs run detached on the server
(systemd-run in the CPU-capped slice when available), so closing the Studio machine does not stop
them; the Studio re-attaches when it starts again.
"""

from __future__ import annotations

import json
import os
import shlex
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import uuid
from collections.abc import Callable
from pathlib import Path

import logging

from .config import atomic_write
from .logs import TRACE
from .store import AUDIO_EXT, Library

log = logging.getLogger("ultraai.processor")
server_log = logging.getLogger("ultraai.server")
FINAL = ("done", "needs_lyrics", "error")
_NO_WINDOW = 0x08000000 if os.name == "nt" else 0  # CREATE_NO_WINDOW: no console flashing

# sid -> running child process (LocalProcessor), so POST /api/songs/{sid}/cancel can kill it
_PROCS: dict[str, subprocess.Popen] = {}


class Cancelled(Exception):
    """The user cancelled this job (POST /api/songs/{sid}/cancel)."""


def _run(argv: list[str], **kw) -> subprocess.CompletedProcess:
    log.log(TRACE, "run %s", " ".join(shlex.quote(a) for a in argv))
    t = time.time()
    r = subprocess.run(argv, capture_output=True, text=True, creationflags=_NO_WINDOW, **kw)
    log.log(TRACE, "-> exit %s in %.1f s%s%s", r.returncode, time.time() - t,
            f"\n{r.stdout.strip()}" if r.stdout.strip() else "", f"\n{r.stderr.strip()}" if r.stderr.strip() else "")
    return r


def progress_dict(server: dict | None, upload: str = "done", download: str = "pending") -> dict:
    """Server status + the Studio's own steps (upload before, download after)."""
    server = dict(server or {})
    stages = [{"key": "upload", "label": "Uploading the audio to the server", "state": upload}]
    stages += server.get("stages") or []
    stages.append({"key": "download", "label": "Downloading the results", "state": download})
    server["stages"] = stages
    return server


class LiveLogTailer:
    """While a job runs, append the new bytes of its live log into ``<song>/.studio/worker.log``
    (the file GET /api/songs/{sid}/worker-log serves) every ``interval`` seconds.

    ``source(offset)`` returns ``(new_bytes, size_now)``: the log bytes past ``offset`` and the
    file size seen.  Local jobs read the job dir on the same disk; SSH jobs run
    ``tail -c +<offset>`` on the server (see local_log_source / ssh_log_source).  On error the
    offset is kept and the next tick retries (transient network, file not created yet).
    stop() when the job reaches a FINAL state — ingest()'s full copy of the finished
    worker.log stays the authoritative final overwrite.
    """

    def __init__(self, lib: Library, sid: str, source: Callable[[int], tuple[bytes, int]],
                 interval: float = 2.0, sleep=None):
        self.lib, self.sid, self.source = lib, sid, source
        self.interval = interval
        self._sleep = sleep  # None -> interruptible wait on the stop event; tests inject one
        self.offset = 0
        self._ev = threading.Event()
        self._epoch = 0  # bumped by start(): ticks of an earlier run must never write again
        self.thread: threading.Thread | None = None

    @property
    def dest(self) -> Path:
        return self.lib.studio_dir(self.sid) / "worker.log"

    def start(self) -> "LiveLogTailer":
        if self.thread is not None:
            return self
        self.offset = 0
        self._epoch += 1
        self.dest.write_bytes(b"")  # fresh log for this run; ingest() overwrites it at the end
        self._ev.clear()
        self.thread = threading.Thread(target=self._loop, args=(self._epoch,), daemon=True,
                                       name=f"live-log-{self.sid[:8]}")
        self.thread.start()
        return self

    def stop(self) -> "LiveLogTailer":
        self._ev.set()
        t, self.thread = self.thread, None
        if t is not None and t.is_alive():
            t.join(timeout=max(2.0, self.interval + 1.0))
        return self

    def _loop(self, epoch: int) -> None:
        while self._epoch == epoch and not self._ev.is_set():
            try:
                chunk, size = self.source(self.offset)
                # A tick can block inside source() far longer than stop()'s join timeout
                # (an ssh call may hang for minutes).  If the job finished meanwhile,
                # ingest()'s full copy is the authoritative log now — a straggler tick
                # discards its bytes instead of appending stale ones after it.  The
                # epoch check also discards ticks of a previous run after a restart.
                if chunk and self._epoch == epoch and not self._ev.is_set():
                    with open(self.dest, "ab") as f:
                        f.write(chunk)
                if size > self.offset:
                    self.offset = size
            except Exception as exc:  # noqa: BLE001 - retried on the next tick
                log.log(TRACE, "live log tail of %s failed: %s", self.sid, exc)
            if self._sleep is None:
                self._ev.wait(self.interval)
            else:
                self._sleep(self.interval)


def local_log_source(job: Path) -> Callable[[int], tuple[bytes, int]]:
    """Tail the log files of a local job dir (same disk): out/worker.log + stderr.txt/log.txt."""
    files = [Path(job) / "out" / "worker.log", Path(job) / "stderr.txt", Path(job) / "log.txt"]
    offs = {f: 0 for f in files}

    def source(_offset: int) -> tuple[bytes, int]:
        chunk = bytearray()
        for f in files:
            try:
                size = f.stat().st_size
                start = offs[f]
                if size < start:  # truncated: start over
                    start = 0
                if size > start:
                    with open(f, "rb") as fh:
                        fh.seek(start)
                        chunk += fh.read(size - start)
                offs[f] = size  # per-file commit: one unreadable file never drops the others' bytes
            except OSError:
                continue  # not created yet, or locked/unreadable right now: retry this file next tick
        return bytes(chunk), sum(offs.values())

    return source


def ssh_log_source(run: Callable[..., str], remote_files: list[str],
                   sid: str = "") -> Callable[[int], tuple[bytes, int]]:
    """Tail remote job log files over ssh: per tick and file one ``tail -c +<offset>`` run.

    ``run`` is SshTransport.run (the module-level _run with shlex-quoted ssh args).  Each call
    prints the remote file size on the first line, then the new bytes.  The tail ends in
    ``|| true``: a missing or unreadable remote file (e.g. ``jobs/<id>/log.txt``, which the
    systemd-run start never creates) then reports size 0 and no bytes instead of failing the
    whole ssh command, so one bad file never discards the tick or blocks the other files'
    bytes.  A real ssh-level failure (connection trouble) still raises: the per-file offsets
    commit only after every file of a tick was read, so a mid-tick error discards the tick
    and the next one re-reads from the last committed offsets — bytes are never lost or
    duplicated (a file's bytes are only consistent with its own offset).  Such failures also
    log a throttled warning (first failure, then at most every ~30 ticks) so the studio log
    shows why live logging is stuck instead of only TRACE.
    """
    offs = {f: 0 for f in remote_files}
    ticks = 0
    warned_at = -30  # tick of the last warning: the first failure warns, then every ~30 ticks

    def source(_offset: int) -> tuple[bytes, int]:
        nonlocal ticks, warned_at
        ticks += 1
        chunk = bytearray()
        pending: dict[str, int] = {}  # this tick's per-file offsets; committed only if every file reads
        try:
            for f in remote_files:
                q = shlex.quote(f)
                out = run(f"sz=$(wc -c < {q} 2>/dev/null || echo 0); printf '%s\\n' \"$sz\"; "
                          f"tail -c +{offs[f] + 1} {q} 2>/dev/null || true")
                head, _, body = out.partition("\n")
                try:
                    size = int(head.strip() or 0)
                except ValueError:
                    size = offs[f]
                start = pending.get(f, offs[f])
                if size < start:  # truncated remotely: start over
                    start = 0
                    pending[f] = 0
                if size > start:
                    chunk += body.encode("utf-8", "replace")
                    pending[f] = size
        except Exception as exc:  # noqa: BLE001 - ssh-level failure: throttled warning, then re-raise
            if ticks - warned_at >= 30:
                log.warning("live log of song %s: reading the remote job log over ssh failed: %s",
                            sid or "?", exc)
                warned_at = ticks
            raise
        offs.update(pending)  # commit only after all files of the tick succeeded
        return bytes(chunk), sum(offs.values())

    return source


class Processor:
    """Base: job preparation and result ingestion shared by local and remote processing."""

    live_log_interval = 2.0  # seconds between live worker-log appends while a job runs

    def __init__(self, lib: Library, log=None, separation: str | None = None, cookies: str = ""):
        self.lib, self.separation = lib, separation
        self.cookies = (cookies or "").strip()  # Studio-set cookies.txt path (a secret; never logged)
        self._cancelled: set[str] = set()

    def cancel(self, sid: str) -> None:
        """Best-effort stop of a running job (overridden by the concrete processors)."""
        self._cancelled.add(sid)

    def _was_cancelled(self, sid: str) -> bool:
        return sid in self._cancelled

    def job_spec(self, sid: str, job_id: str) -> dict:
        st = self.lib.state(sid)
        suffix = Path(st.audio).suffix.lower()
        if suffix not in AUDIO_EXT:  # never hand an arbitrary suffix to the worker / the shell
            raise ValueError(f"unsupported audio file type {suffix!r} ({st.audio!r})")
        spec = {"id": job_id, "audio": "audio" + suffix, "artist": st.artist,
                "title": st.title, "language": st.language}
        if self.cookies:  # applied by the worker via ULTRAAI_COOKIES (see worker.apply_options)
            spec["cookies"] = self.cookies
        if self.separation:
            spec["separation"] = self.separation
        if st.options:
            spec["options"] = dict(st.options)
            if st.options.get("separation"):
                spec["separation"] = st.options["separation"]
        lyr = self.lib.studio_dir(sid) / "lyrics.txt"
        if lyr.exists() and lyr.read_text(encoding="utf-8").strip():
            spec["lyrics"] = lyr.read_text(encoding="utf-8")
        return spec

    def process(self, sid: str, stage=None) -> str:  # pragma: no cover - interface
        raise NotImplementedError

    def ingest(self, sid: str, out: Path, status: dict) -> str:
        """Copy a finished job's results into the song folder; returns the new state."""
        sd = self.lib.studio_dir(sid)
        wl = out / "worker.log"
        if wl.exists():  # the server's own log of this job, into ours
            shutil.copy2(wl, sd / "worker.log")
            for line in wl.read_text(encoding="utf-8", errors="replace").splitlines():
                lvl = logging.ERROR if " ERROR " in line else logging.WARNING if " WARNING " in line else logging.DEBUG
                server_log.log(lvl, line)
        log.info("results for %s: %s", sid, status.get("state"))
        for name in ("editor.json", "vocals.ogg"):
            if (out / name).exists():
                shutil.copy2(out / name, sd / name)
        if status.get("state") == "needs_lyrics":
            (sd / "lyrics_draft.txt").write_text(status.get("draft", ""), encoding="utf-8")
            self.lib.update(sid, state="needs_lyrics", stage="no lyrics found - paste them", error="")
            return "needs_lyrics"
        if status.get("state") != "done":
            self.lib.update(sid, state="error", stage="", error=status.get("error", "processing failed"))
            return "error"
        st = self.lib.state(sid)
        folder = self.lib.folder(sid)
        txt = folder / f"{folder.name}.txt"
        text = (out / "song.txt").read_text(encoding="utf-8")
        text = text.replace(f"#MP3:{_job_audio(text)}", f"#MP3:{st.audio}").replace(
            f"#AUDIO:{_job_audio(text, 'AUDIO')}", f"#AUDIO:{st.audio}")
        if txt.exists():
            self.lib.save_version(sid, txt.read_text(encoding="utf-8"), "before-reprocess")
        atomic_write(txt, text.encode("utf-8"))
        self.lib.save_version(sid, text, "auto")
        from .. import config
        for ext, key in ((".lrc", "export_lrc"), (".ass", "export_ass")):
            src = out / f"song{ext}"
            if config.get_bool(key) and src.exists():
                shutil.copy2(src, txt.with_suffix(ext))
        side = json.loads((out / "song.ultraai.json").read_text(encoding="utf-8"))
        atomic_write(txt.with_suffix(".ultraai.json"), json.dumps(side, ensure_ascii=False).encode("utf-8"))
        n = len(side.get("issues", []))
        self.lib.apply_media_headers(sid)
        self.lib.update(sid, state="needs_review", stage="", error="", issues=n, dismissed=[],
                        lyrics_source=side.get("lyrics_source", ""), job={}, lyrics_info=side.get("lyrics") or {},
                        language=st.language or side.get("language", ""), doc_version=st.doc_version + 1,
                        warning=side.get("song_warning") or "")
        return "needs_review"


def _job_audio(text: str, key: str = "MP3") -> str:
    for ln in text.splitlines():
        if ln.startswith(f"#{key}:"):
            return ln.split(":", 1)[1]
    return ""


class LocalProcessor(Processor):
    """Run the pipeline on this machine (needs the full worker install)."""

    def process(self, sid: str, stage=None) -> str:
        job = self.lib.studio_dir(sid) / "job"
        shutil.rmtree(job, ignore_errors=True)
        job.mkdir()
        spec = self.job_spec(sid, uuid.uuid4().hex[:12])
        shutil.copy2(self.lib.folder(sid) / self.lib.state(sid).audio, job / spec["audio"])
        (job / "job.json").write_text(json.dumps(spec, ensure_ascii=False), encoding="utf-8")
        errf = open(job / "stderr.txt", "w", encoding="utf-8")  # noqa: SIM115 - a file, never a full pipe
        proc = subprocess.Popen([sys.executable, "-m", "ultraai.cli", "process", str(job)],
                                stdout=subprocess.DEVNULL, stderr=errf, text=True, creationflags=_NO_WINDOW)
        _PROCS[sid] = proc
        tailer = LiveLogTailer(self.lib, sid, local_log_source(job), interval=self.live_log_interval).start()
        try:
            from ..worker import read_status

            while proc.poll() is None:
                if stage:
                    stage(progress_dict(read_status(job), upload="skipped", download="skipped"))
                time.sleep(2.0)
        finally:
            tailer.stop()  # job over: the ingest() copy below is the authoritative overwrite
            _PROCS.pop(sid, None)
            errf.close()
        if self._was_cancelled(sid):
            raise Cancelled(sid)
        st = read_status(job)
        if st.get("state") not in FINAL:
            st = {"state": "error",
                  "error": (job / "stderr.txt").read_text(encoding="utf-8", errors="replace")[-500:] or "worker crashed"}
        state = self.ingest(sid, job / "out", st)
        shutil.rmtree(job, ignore_errors=True)
        return state

    def cancel(self, sid: str) -> None:
        super().cancel(sid)
        proc = _PROCS.get(sid)
        if proc is not None and proc.poll() is None:
            log.info("killing the local worker process of %s", sid)
            proc.kill()


class SshTransport:
    """Run commands / copy files on the server with the system OpenSSH client."""

    def __init__(self, host: str, port: int | None = None, extra: list[str] | None = None):
        self.host = host
        self.opts = ["-o", "BatchMode=yes", "-o", "ConnectTimeout=15", "-o", "ServerAliveInterval=30"]
        if port:
            self.opts += ["-p", str(port)]
        self.opts += extra or []

    def run(self, cmd: str, timeout: float = 120) -> str:
        r = _run(["ssh", *self.opts, self.host, cmd], timeout=timeout)
        if r.returncode != 0:
            raise RuntimeError(f"ssh {self.host}: {r.stderr.strip() or r.stdout.strip()}")
        return r.stdout

    def stream(self, cmd: str):
        """Yield output lines of a long-running remote command."""
        p = subprocess.Popen(["ssh", *self.opts, self.host, cmd], stdout=subprocess.PIPE,
                             stderr=subprocess.PIPE, text=True, creationflags=_NO_WINDOW)
        assert p.stdout is not None
        yield from p.stdout
        p.wait()
        if p.returncode not in (0, None):
            raise ConnectionError((p.stderr.read() if p.stderr else "").strip() or f"ssh exit {p.returncode}")

    def put(self, local: Path, remote: str) -> None:
        scp_opts = [o.replace("-p", "-P") if o == "-p" else o for o in self.opts]
        r = _run(["scp", "-q", *scp_opts, str(local), f"{self.host}:{remote}"], timeout=1800)
        if r.returncode != 0:
            raise RuntimeError(f"upload failed: {r.stderr.strip()}")

    def get_dir(self, remote: str, local: Path) -> None:
        scp_opts = [o.replace("-p", "-P") if o == "-p" else o for o in self.opts]
        r = _run(["scp", "-q", "-r", *scp_opts, f"{self.host}:{remote}", str(local)], timeout=1800)
        if r.returncode != 0:
            raise RuntimeError(f"download failed: {r.stderr.strip()}")


class ShellTransport(SshTransport):
    """Same interface on this machine (tests, or a Studio running on the server itself).
    ``home`` plays the role of the remote home directory."""

    def __init__(self, home: Path):
        self.home = Path(home)

    def run(self, cmd: str, timeout: float = 120) -> str:
        r = subprocess.run(["bash", "-c", cmd], cwd=self.home, capture_output=True, text=True, timeout=timeout)
        if r.returncode != 0:
            raise RuntimeError(r.stderr.strip() or r.stdout.strip())
        return r.stdout

    def stream(self, cmd: str):
        p = subprocess.Popen(["bash", "-c", cmd], cwd=self.home, stdout=subprocess.PIPE, text=True)
        assert p.stdout is not None
        yield from p.stdout
        p.wait()

    def put(self, local: Path, remote: str) -> None:
        shutil.copy2(local, self.home / remote)

    def get_dir(self, remote: str, local: Path) -> None:
        shutil.copytree(self.home / remote, Path(local) / Path(remote).name, dirs_exist_ok=True)


# started detached on the server: in the CPU-capped slice if systemd is there, else nohup
REMOTE_START = ("cd {dir} && if command -v systemd-run >/dev/null && systemd-run --user --quiet --collect "
                "--slice=ultraai.slice --unit=ultraai-job-{id} -p CPUWeight=10000 -p WorkingDirectory=\"$PWD\" "
                "{ultraai} process jobs/{id} 2>/dev/null; then true; else "
                "nohup {ultraai} process jobs/{id} > jobs/{id}/log.txt 2>&1 < /dev/null & fi")


class SshProcessor(Processor):
    start_template = REMOTE_START

    def __init__(self, lib: Library, transport: SshTransport, remote_dir: str = "UltraAI",
                 ultraai: str = ".venv/bin/ultraai", log=print, separation: str | None = None,
                 cookies: str = ""):
        super().__init__(lib, log, separation, cookies)
        self.t, self.dir, self.ultraai = transport, remote_dir, ultraai

    def check(self) -> str:
        """Connection test for the settings page; also reaps remote job dirs older than 24 h."""
        self._reap_stale_jobs()
        return self.t.run(f"cd {shlex.quote(self.dir)} && {shlex.quote(self.ultraai)} --help >/dev/null "
                          f"&& echo ok").strip()

    def _reap_stale_jobs(self) -> None:
        """rm -rf the job dirs untouched for more than 24 h (best effort)."""
        jobs = f"{self.dir}/jobs"
        try:
            self.t.run(f"find {shlex.quote(jobs)} -mindepth 1 -maxdepth 1 -type d -mmin +1440 "
                       f"-exec rm -rf {{}} +", timeout=120)
        except RuntimeError as exc:
            log.warning("could not reap stale remote job dirs: %s", exc)

    def cancel(self, sid: str) -> None:
        super().cancel(sid)
        st = self.lib.state(sid)
        rid = st.job.get("remote_id")
        if rid:
            unit = f"ultraai-job-{rid}.service"
            try:  # best effort: also covers the nohup fallback (systemctl then just fails)
                self.t.run(f"systemctl --user stop {shlex.quote(unit)} 2>/dev/null || true", timeout=60)
            except RuntimeError as exc:
                log.warning("could not stop remote job %s: %s", rid, exc)

    def process(self, sid: str, stage=None) -> str:
        st = self.lib.state(sid)
        job_id = st.job.get("remote_id")
        jd = f"{self.dir}/jobs/{job_id}" if job_id else None
        if not job_id:  # new job: upload + start
            job_id = uuid.uuid4().hex[:12]
            jd = f"{self.dir}/jobs/{job_id}"
            spec = self.job_spec(sid, job_id)
            stage and stage(progress_dict({"stage": "Uploading the audio"}, upload="running"))
            log.info("uploading %s as job %s", st.audio, job_id)
            self.t.run(f"mkdir -p {shlex.quote(jd)}")
            with tempfile.TemporaryDirectory() as tmp:
                jf = Path(tmp) / "job.json"
                jf.write_text(json.dumps(spec, ensure_ascii=False), encoding="utf-8")
                self.t.put(self.lib.folder(sid) / st.audio, f"{jd}/{spec['audio']}")
                self.t.put(jf, f"{jd}/job.json")
            self.t.run(self.start_template.format(dir=shlex.quote(self.dir), id=job_id,
                                                  ultraai=shlex.quote(self.ultraai)))
            self.lib.update(sid, job={"remote_id": job_id, "started": time.time()})
        tailer = LiveLogTailer(self.lib, sid,
                               ssh_log_source(self.t.run, [f"{jd}/out/worker.log", f"{jd}/log.txt"], sid=sid),
                               interval=self.live_log_interval).start()
        try:
            status = self._follow(jd, stage, sid)
        finally:
            tailer.stop()  # job final: the ingest() copy below is the authoritative overwrite
        with tempfile.TemporaryDirectory() as tmp:
            stage and stage(progress_dict({**status, "stage": "Downloading the results", "eta": 5},
                                          download="running"))
            try:
                self.t.get_dir(f"{jd}/out", Path(tmp))
            except RuntimeError as exc:
                if status.get("state") in ("done", "needs_lyrics"):
                    raise
                log.warning("could not fetch the server log: %s", exc)
            (Path(tmp) / "out").mkdir(exist_ok=True)
            state = self.ingest(sid, Path(tmp) / "out", status)
        try:
            self.t.run(f"rm -rf {shlex.quote(jd)}")
        except RuntimeError:
            pass
        return state

    def _follow(self, jd: str, stage, sid: str | None = None) -> dict:
        """Stream the job status; reconnect after network trouble."""
        last: dict = {}
        failures = 0
        while True:
            if sid is not None and self._was_cancelled(sid):
                raise Cancelled(sid)
            try:
                for line in self.t.stream(f"{shlex.quote(self._abs(self.ultraai))} job-status "
                                          f"{shlex.quote(jd)} --follow"):
                    try:
                        last = json.loads(line)
                    except ValueError:
                        continue
                    failures = 0
                    log.log(TRACE, "status %s", line.strip())
                    if stage:
                        stage(progress_dict(last))
                    if last.get("state") in FINAL:
                        return last
            except (ConnectionError, OSError, RuntimeError) as exc:
                log.warning("lost connection to the server (%s); retrying", exc)
            failures += 1
            if last.get("state") in FINAL:
                return last
            time.sleep(min(60, 5 * failures))

    def _abs(self, path: str) -> str:
        return path if path.startswith("/") else f"{self.dir}/{path}"
