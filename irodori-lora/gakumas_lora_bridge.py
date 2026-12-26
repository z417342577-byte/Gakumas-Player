"""OpenAI-compatible local bridge from Gakumas Player to Irodori-TTS-Server.

The upstream server already supports per-request ``irodori.lora_adapter`` and
explicit reference paths.  Gakumas only sends a voice ID, text and optional
caption, so this bridge resolves a voice ID to the matching LoRA adapter and
reference latents/audio discovered under ``--lora-root`` before forwarding the
request to the upstream Irodori server.
"""

from __future__ import annotations

import argparse
import http.client
import json
import os
import re
import select
import socket
import sys
import threading
import time
from dataclasses import dataclass
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any


BRIDGE_NAME = "gakumas-lora-bridge"
BRIDGE_VERSION = 3
MISSING = object()
REFERENCE_KEYS = (
    "ref_wav",
    "ref_wavs",
    "ref_latent",
    "ref_latents",
    "ref_embed",
    "no_ref",
)


class ClientCancelled(Exception):
    """The requester disconnected or a newer playback session superseded it."""


def _read_json(path: Path) -> Any:
    try:
        return json.loads(path.read_text(encoding="utf-8-sig"))
    except (OSError, ValueError):
        return None


def _safe_id(value: Any) -> str:
    raw = str(value or "").strip().lower()
    raw = re.sub(r"[^a-z0-9_-]+", "_", raw)
    return raw.strip("_-")


@dataclass(frozen=True)
class VoiceBinding:
    voice_id: str
    adapter: str | None = None
    ref_latents: tuple[str, ...] = ()
    ref_wavs: tuple[str, ...] = ()
    aliases: tuple[str, ...] = ()
    project_dir: str = ""

    def public_dict(self) -> dict[str, Any]:
        return {
            "id": self.voice_id,
            "aliases": list(self.aliases),
            "lora_adapter": self.adapter,
            "reference_latents": len(self.ref_latents),
            "reference_wavs": len(self.ref_wavs),
            "project_dir": self.project_dir,
        }


def _discover_project(project_dir: Path, profile: str) -> VoiceBinding | None:
    adapter_dir = project_dir / profile
    if not (adapter_dir / "adapter_config.json").is_file() or not (
        adapter_dir / "adapter_model.safetensors"
    ).is_file():
        # Also allow placing adapter_config.json / adapter_model.safetensors directly
        # inside a character directory.
        if (project_dir / "adapter_config.json").is_file() and (
            project_dir / "adapter_model.safetensors"
        ).is_file():
            adapter_dir = project_dir
        else:
            return None

    project = _read_json(project_dir / "project.json")
    if not isinstance(project, dict):
        project = {}

    dir_id = _safe_id(project_dir.name)
    base_dir_id = re.sub(r"_(lora|adapter|small)$", "", dir_id) or dir_id
    canonical = _safe_id(project.get("slug")) or base_dir_id

    aliases: list[str] = []
    for candidate in (
        canonical,
        base_dir_id,
        dir_id,
        _safe_id(project.get("speaker_code")),
        _safe_id(project.get("speaker_id")),
    ):
        if candidate and candidate not in aliases:
            aliases.append(candidate)

    ref_dir = project_dir / "reference"
    manifest = _read_json(ref_dir / "manifest.json")
    latents: list[str] = []
    wavs: list[str] = []
    references = manifest.get("references") if isinstance(manifest, dict) else None
    if isinstance(references, list):
        for item in references:
            if not isinstance(item, dict):
                continue
            latent_value = item.get("latent_path")
            wav_value = item.get("audio_path")
            if isinstance(latent_value, str):
                latent_path = (ref_dir / latent_value).resolve()
                if latent_path.is_file():
                    latents.append(str(latent_path))
            if isinstance(wav_value, str):
                wav_path = (ref_dir / wav_value).resolve()
                if wav_path.is_file():
                    wavs.append(str(wav_path))

    # If a manifest is absent, still discover simple reference files in order.
    if not latents and not wavs and ref_dir.is_dir():
        latents = [str(p.resolve()) for p in sorted(ref_dir.glob("reference_*.pt"))]
        wavs = [str(p.resolve()) for p in sorted(ref_dir.glob("reference_*.wav"))]

    # Prefer precomputed latents only when every manifest reference has one.
    if isinstance(references, list) and references:
        latent_ok = len(latents) == sum(
            1 for item in references if isinstance(item, dict) and item.get("latent_path")
        )
        if not latent_ok or len(latents) != len(references):
            latents = []

    return VoiceBinding(
        voice_id=canonical,
        adapter=str(adapter_dir.resolve()),
        ref_latents=tuple(latents),
        ref_wavs=tuple(wavs),
        aliases=tuple(aliases),
        project_dir=str(project_dir.resolve()),
    )


def discover_bindings(lora_root: Path, profile: str = "small") -> dict[str, VoiceBinding]:
    found: dict[str, VoiceBinding] = {}
    if not lora_root.is_dir():
        return found
    for project_dir in sorted(lora_root.iterdir(), key=lambda p: p.name.lower()):
        if not project_dir.is_dir():
            continue
        binding = _discover_project(project_dir, profile)
        if binding is None:
            continue
        for alias in binding.aliases or (binding.voice_id,):
            found[alias] = binding
    return found


def load_bindings(
    lora_root: Path, profile: str, bindings_file: Path | None
) -> dict[str, VoiceBinding]:
    bindings = discover_bindings(lora_root, profile)
    if bindings_file and bindings_file.is_file():
        custom = _read_json(bindings_file)
        if isinstance(custom, dict):
            for raw_id, raw in custom.items():
                voice_id = _safe_id(raw_id)
                if not voice_id or not isinstance(raw, dict):
                    continue
                aliases = [voice_id]
                for alias in raw.get("aliases") or []:
                    safe = _safe_id(alias)
                    if safe and safe not in aliases:
                        aliases.append(safe)
                adapter = raw.get("adapter") or raw.get("lora_adapter")
                ref_latents = raw.get("ref_latents") or []
                ref_wavs = raw.get("ref_wavs") or []
                if not isinstance(ref_latents, list) or not isinstance(ref_wavs, list):
                    raise ValueError(f"Invalid reference arrays for custom voice {raw_id!r}")
                binding = VoiceBinding(
                    voice_id=voice_id,
                    adapter=None if adapter is None else str(adapter),
                    ref_latents=tuple(str(p) for p in ref_latents),
                    ref_wavs=tuple(str(p) for p in ref_wavs),
                    aliases=tuple(aliases),
                )
                for alias in aliases:
                    bindings[alias] = binding
    return bindings


class BindingStore:
    def __init__(self, lora_root: Path, profile: str, bindings_file: Path | None, ttl: float = 3.0):
        self.lora_root = lora_root
        self.profile = profile
        self.bindings_file = bindings_file
        self.ttl = ttl
        self._lock = threading.Lock()
        self._loaded_at = 0.0
        self._bindings: dict[str, VoiceBinding] = {}

    def get(self) -> dict[str, VoiceBinding]:
        now = time.monotonic()
        with self._lock:
            if not self._bindings or now - self._loaded_at >= self.ttl:
                self._bindings = load_bindings(self.lora_root, self.profile, self.bindings_file)
                self._loaded_at = now
            return dict(self._bindings)

    def public_list(self) -> list[dict[str, Any]]:
        seen: set[str] = set()
        result: list[dict[str, Any]] = []
        for binding in self.get().values():
            key = str(binding.adapter or binding.voice_id)
            if key in seen:
                continue
            seen.add(key)
            result.append(binding.public_dict())
        return sorted(result, key=lambda item: item["id"])


def _voice_id_from_payload(payload: dict[str, Any]) -> str:
    raw = payload.get("voice")
    if isinstance(raw, str):
        return raw.strip().lower()
    if isinstance(raw, dict):
        for key in ("id", "name", "voice_id"):
            value = raw.get(key)
            if isinstance(value, str) and value.strip():
                return value.strip().lower()
    return ""


def apply_voice_binding(
    payload: dict[str, Any], bindings: dict[str, VoiceBinding]
) -> tuple[dict[str, Any], VoiceBinding | None]:
    modified = json.loads(json.dumps(payload))
    requested = _voice_id_from_payload(modified)
    if not requested or requested in {"none", "default"}:
        modified["voice"] = "none"
        return modified, None

    binding = bindings.get(requested)
    if binding is None:
        available = sorted({item.voice_id for item in bindings.values()} | {"none"})
        raise ValueError(
            f"Unknown voice ID {requested!r}. Available LoRA voices: {', '.join(available)}."
        )

    irodori = modified.get("irodori")
    if irodori is None:
        irodori = {}
        modified["irodori"] = irodori
    if not isinstance(irodori, dict):
        raise ValueError("'irodori' must be a JSON object when provided.")

    modified["voice"] = binding.voice_id
    has_explicit_reference = any(
        key in irodori and irodori.get(key) not in (None, [], "") for key in REFERENCE_KEYS
    ) or any(
        key in modified and modified.get(key) not in (None, [], "") for key in REFERENCE_KEYS
    )
    if not has_explicit_reference:
        if binding.ref_latents:
            irodori["ref_latents"] = list(binding.ref_latents)
        elif binding.ref_wavs:
            irodori["ref_wavs"] = list(binding.ref_wavs)

    if binding.adapter and not irodori.get("lora_adapter"):
        irodori["lora_adapter"] = binding.adapter
    return modified, binding


class BridgeHandler(BaseHTTPRequestHandler):
    server_version = "GakumasIrodoriBridge/1.0"
    protocol_version = "HTTP/1.1"

    @property
    def bridge(self) -> "BridgeServer":
        return self.server.bridge  # type: ignore[attr-defined]

    def log_message(self, fmt: str, *args: Any) -> None:
        stamp = time.strftime("%H:%M:%S")
        sys.stdout.write(f"[{stamp}] {self.address_string()} {fmt % args}\n")
        sys.stdout.flush()

    def _json(self, status: int, payload: Any) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("Connection", "close")
        self.end_headers()
        self.wfile.write(body)

    def _error(self, status: int, message: str) -> None:
        self._json(status, {"error": {"message": message, "type": "gakumas_bridge_error"}})

    def _check_local_request(self) -> bool:
        client = str(self.client_address[0])
        if client not in {"127.0.0.1", "::1", "localhost"}:
            self._error(403, "Only loopback clients may access the bridge.")
            return False
        origin = self.headers.get("Origin")
        if origin:
            allowed = {
                f"http://127.0.0.1:{self.bridge.port}",
                f"http://localhost:{self.bridge.port}",
            }
            if origin not in allowed:
                self._error(403, "Cross-origin browser access is not allowed.")
                return False
        return True

    def _header_token(self, name: str) -> str:
        raw = self.headers.get(name, "")
        return re.sub(r"[^A-Za-z0-9_.:-]+", "_", raw.strip())[:180]

    def _client_disconnected(self) -> bool:
        sock = getattr(self, "connection", None)
        if sock is None:
            return True
        try:
            readable, _writable, _errors = select.select([sock], [], [], 0)
            if not readable:
                return False
            return sock.recv(1, socket.MSG_PEEK) == b""
        except (BlockingIOError, InterruptedError):
            return False
        except (OSError, ValueError):
            return True

    def _upstream_request(
        self,
        method: str,
        path: str,
        body: bytes | None = None,
        headers: dict[str, str] | None = None,
        timeout: float | None = None,
        cancel_check: Any = None,
    ) -> tuple[int, dict[str, str], bytes]:
        request_timeout = (
            float(timeout)
            if timeout is not None
            else (self.bridge.query_timeout if method == "GET" else self.bridge.request_budget)
        )
        connection = http.client.HTTPConnection(
            self.bridge.upstream_host, self.bridge.upstream_port, timeout=max(1.0, request_timeout)
        )
        cancelled = threading.Event()
        stop_watch = threading.Event()

        def watch_for_cancel() -> None:
            while not stop_watch.wait(0.05):
                if not cancel_check or not cancel_check():
                    continue
                cancelled.set()
                upstream_socket = connection.sock
                if upstream_socket is not None:
                    try:
                        upstream_socket.shutdown(socket.SHUT_RDWR)
                    except OSError:
                        pass
                try:
                    connection.close()
                except Exception:
                    pass
                return

        watcher = None
        if cancel_check:
            watcher = threading.Thread(target=watch_for_cancel, daemon=True)
            watcher.start()
        try:
            connection.request(method, path, body=body, headers=headers or {})
            response = connection.getresponse()
            if cancelled.is_set():
                raise ClientCancelled()
            response_body = response.read()
            if cancelled.is_set():
                raise ClientCancelled()
            response_headers = {key.lower(): value for key, value in response.getheaders()}
            return response.status, response_headers, response_body
        except (OSError, http.client.HTTPException) as exc:
            if cancelled.is_set() or (cancel_check and cancel_check()):
                raise ClientCancelled() from exc
            raise
        finally:
            stop_watch.set()
            if watcher is not None:
                watcher.join(timeout=0.3)
            connection.close()

    def _safe_json(self, status: int, payload: Any) -> None:
        try:
            self._json(status, payload)
        except (BrokenPipeError, ConnectionAbortedError, ConnectionResetError):
            self.log_message("client disconnected before the error response was sent")

    def _proxy_bytes(self, status: int, headers: dict[str, str], body: bytes) -> None:
        self.send_response(status)
        self.send_header(
            "Content-Type", headers.get("content-type", "application/octet-stream")
        )
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", headers.get("cache-control", "no-store"))
        self.send_header("Connection", "close")
        self.end_headers()
        if body:
            self.wfile.write(body)

    def do_GET(self) -> None:  # noqa: N802 - BaseHTTPRequestHandler API
        if not self._check_local_request():
            return
        path = self.path.split("?", 1)[0]
        if path == "/v1/audio/lora-voices":
            return self._json(
                200,
                {
                    "object": "list",
                    "lora_root": str(self.bridge.binding_store.lora_root),
                    "profile": self.bridge.binding_store.profile,
                    "data": self.bridge.binding_store.public_list(),
                },
            )
        if path == "/health":
            try:
                status, _headers, body = self._upstream_request("GET", "/health")
                payload = json.loads(body.decode("utf-8")) if body else {}
                if not isinstance(payload, dict):
                    payload = {}
                if status == 200:
                    payload["bridge"] = {
                        "name": BRIDGE_NAME,
                        "version": BRIDGE_VERSION,
                        "upstream": f"http://{self.bridge.upstream_host}:{self.bridge.upstream_port}",
                        "loRA_voices": [item["id"] for item in self.bridge.binding_store.public_list()],
                    }
                return self._json(status, payload)
            except Exception as exc:  # pragma: no cover - network failure path
                return self._json(
                    503,
                    {
                        "status": "error",
                        "error": f"Upstream Irodori-TTS is unavailable: {exc}",
                        "bridge": {"name": BRIDGE_NAME, "version": BRIDGE_VERSION},
                    },
                )
        if path in {"/v1/models", "/v1/audio/voices"}:
            try:
                status, headers, body = self._upstream_request("GET", path)
                return self._proxy_bytes(status, headers, body)
            except Exception as exc:
                return self._error(503, f"Upstream Irodori-TTS is unavailable: {exc}")
        self._error(404, "Not found.")

    def do_POST(self) -> None:  # noqa: N802 - BaseHTTPRequestHandler API
        if not self._check_local_request():
            return
        path = self.path.split("?", 1)[0]
        if path != "/v1/audio/speech":
            return self._error(404, "Not found.")
        length_header = self.headers.get("Content-Length", "")
        try:
            length = int(length_header)
        except ValueError:
            return self._error(411, "Content-Length is required.")
        if length <= 0 or length > 1024 * 1024:
            return self._error(413, "Request body is empty or too large.")
        raw = self.rfile.read(length)
        try:
            payload = json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, ValueError):
            return self._error(400, "Request body must be valid JSON.")
        if not isinstance(payload, dict):
            return self._error(400, "Request body must be a JSON object.")
        try:
            modified, binding = apply_voice_binding(payload, self.bridge.binding_store.get())
        except ValueError as exc:
            return self._error(400, str(exc))

        outbound = json.dumps(modified, ensure_ascii=False).encode("utf-8")
        headers = {
            "Content-Type": "application/json",
            "Accept": self.headers.get("Accept", "audio/wav"),
            "Content-Length": str(len(outbound)),
        }
        authorization = self.headers.get("Authorization")
        if authorization:
            headers["Authorization"] = authorization
        voice_label = binding.voice_id if binding else modified.get("voice", "none")
        adapter_label = binding.adapter if binding else "base"
        session = self._header_token("X-Gakumas-Session")
        request_id = self._header_token("X-Gakumas-Request-Id")
        session_epoch = self.bridge.activate_session(session) if session else 0

        def session_cancelled() -> bool:
            return bool(session and not self.bridge.session_is_current(session, session_epoch))

        def cancel_requested() -> bool:
            return self._client_disconnected() or session_cancelled()

        def report_cancelled(stage: str) -> None:
            if session_cancelled():
                self.log_message(
                    "speech voice=%s request=%s cancelled while %s (superseded by a newer session)",
                    voice_label,
                    request_id or "-",
                    stage,
                )
                self._safe_json(
                    409,
                    {
                        "error": {
                            "message": "这条配音已被新的播放会话取消。",
                            "type": "gakumas_bridge_cancelled",
                        }
                    },
                )
            else:
                self.log_message(
                    "speech voice=%s request=%s cancelled while %s (client disconnected)",
                    voice_label,
                    request_id or "-",
                    stage,
                )

        self.log_message(
            "speech voice=%s adapter=%s session=%s request=%s",
            voice_label,
            adapter_label,
            session or "-",
            request_id or "-",
        )
        deadline = time.monotonic() + self.bridge.request_budget
        lock = self.bridge.synthesis_lock
        acquired = False
        try:
            while True:
                if cancel_requested():
                    return report_cancelled("queued")
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    return self._safe_json(
                        504,
                        {
                            "error": {
                                "message": "Irodori-TTS 配音排队超时，请稍后重试。",
                                "type": "gakumas_bridge_timeout",
                            }
                        },
                    )
                if lock.acquire(timeout=min(0.1, remaining)):
                    acquired = True
                    break
            if cancel_requested():
                return report_cancelled("acquiring the synthesis slot")
            remaining = deadline - time.monotonic()
            if remaining <= 1:
                return self._safe_json(
                    504,
                    {
                        "error": {
                            "message": "Irodori-TTS 配音超时，请重试。",
                            "type": "gakumas_bridge_timeout",
                        }
                    },
                )
            try:
                status, response_headers, body = self._upstream_request(
                    "POST",
                    "/v1/audio/speech",
                    body=outbound,
                    headers=headers,
                    timeout=remaining,
                    cancel_check=cancel_requested,
                )
                try:
                    self._proxy_bytes(status, response_headers, body)
                except (BrokenPipeError, ConnectionAbortedError, ConnectionResetError):
                    self.log_message("speech client disconnected before audio delivery completed")
            except ClientCancelled:
                report_cancelled("synthesizing")
                return
            except TimeoutError:
                self._safe_json(
                    504,
                    {
                        "error": {
                            "message": "上游 Irodori-TTS 合成超时，本条语音未生成，请重试。",
                            "type": "gakumas_bridge_timeout",
                        }
                    },
                )
        except Exception as exc:
            if cancel_requested():
                report_cancelled("handling the request")
                return
            self._safe_json(
                503,
                {
                    "error": {
                        "message": f"Upstream Irodori-TTS is unavailable: {exc}",
                        "type": "gakumas_bridge_error",
                    }
                },
            )
        finally:
            if acquired:
                lock.release()


class BridgeServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True

    def __init__(
        self,
        address: tuple[str, int],
        *,
        upstream_host: str,
        upstream_port: int,
        binding_store: BindingStore,
        request_budget: float = 280.0,
        query_timeout: float = 15.0,
    ) -> None:
        super().__init__(address, BridgeHandler)
        self.port = int(address[1])
        self.upstream_host = upstream_host
        self.upstream_port = upstream_port
        self.binding_store = binding_store
        self.request_budget = max(10.0, float(request_budget))
        self.query_timeout = max(1.0, float(query_timeout))
        self.synthesis_lock = threading.Lock()
        self._session_lock = threading.Lock()
        self._session_epoch = 0
        self._active_sessions: dict[str, tuple[str, int]] = {}
        self.bridge = self

    @staticmethod
    def _session_scope(session: str) -> str:
        return session.split(":", 1)[0] if ":" in session else session

    def activate_session(self, session: str) -> int:
        if not session:
            return 0
        scope = self._session_scope(session)
        with self._session_lock:
            current = self._active_sessions.get(scope)
            if current and current[0] == session:
                return current[1]
            self._session_epoch += 1
            epoch = self._session_epoch
            self._active_sessions[scope] = (session, epoch)
            return epoch

    def session_is_current(self, session: str, epoch: int) -> bool:
        if not session or not epoch:
            return True
        scope = self._session_scope(session)
        with self._session_lock:
            current = self._active_sessions.get(scope)
            return bool(current and current[0] == session and current[1] == epoch)


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--host", default=os.environ.get("GAKUMAS_BRIDGE_HOST", "127.0.0.1"))
    parser.add_argument(
        "--port", type=int, default=int(os.environ.get("GAKUMAS_BRIDGE_PORT", "7862"))
    )
    parser.add_argument("--upstream-host", default="127.0.0.1")
    parser.add_argument(
        "--upstream-port", type=int, default=int(os.environ.get("IRODORI_UPSTREAM_PORT", "8088"))
    )
    parser.add_argument(
        "--lora-root",
        type=Path,
        default=Path(os.environ.get("GAKUMAS_LORA_ROOT", r"D:\bot\Irodori-TTS\lora")),
    )
    parser.add_argument("--profile", default=os.environ.get("GAKUMAS_LORA_PROFILE", "small"))
    parser.add_argument(
        "--request-budget",
        type=float,
        default=float(os.environ.get("GAKUMAS_TTS_REQUEST_BUDGET", "280")),
    )
    parser.add_argument(
        "--query-timeout",
        type=float,
        default=float(os.environ.get("GAKUMAS_TTS_QUERY_TIMEOUT", "15")),
    )
    parser.add_argument("--bindings", type=Path, default=None)
    return parser.parse_args()


def main() -> int:
    args = parse_args()
    bindings_file = args.bindings
    if bindings_file is None:
        candidate = Path(__file__).with_name("lora-bindings.json")
        bindings_file = candidate if candidate.is_file() else None
    store = BindingStore(args.lora_root.resolve(), args.profile, bindings_file)
    server = BridgeServer(
        (args.host, args.port),
        upstream_host=args.upstream_host,
        upstream_port=args.upstream_port,
        binding_store=store,
        request_budget=args.request_budget,
        query_timeout=args.query_timeout,
    )
    sys.stdout.write(
        f"[{time.strftime('%H:%M:%S')}] Gakumas LoRA bridge listening on "
        f"http://{args.host}:{args.port} -> http://{args.upstream_host}:{args.upstream_port}\n"
    )
    sys.stdout.flush()
    try:
        server.serve_forever(poll_interval=0.5)
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
