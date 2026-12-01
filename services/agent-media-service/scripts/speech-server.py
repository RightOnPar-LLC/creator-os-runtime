#!/usr/bin/env python3
"""Local speech sidecar for COMM-P4 (systemd: comms-speech.service).

Owns the models so the Rust agent-media service stays thin:
  STT: faster-whisper `tiny` (CPU int8) — open source, local.
  TTS: Piper `en_US-lessac-medium` — open source, local.
No cloud speech service is ever called.

Endpoints (loopback only, default 127.0.0.1:8899):
  GET  /health -> {"ok": true, "stt": ..., "tts": ...}
  POST /stt    body: raw audio bytes (wav/ogg/mp4/...) -> {"text", "language", "duration"}
  POST /tts    JSON {"text": "..."} -> wav bytes (22050 Hz mono)

Env:
  SPEECH_PORT   (default 8899)
  STT_MODEL     (default tiny)
  PIPER_BIN     (default /home/meshtool/comms-tts/piper/piper)
  PIPER_MODEL   (default /home/meshtool/comms-tts/en_US-lessac-medium.onnx)
"""

import json
import os
import subprocess
import tempfile
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import numpy as np
from faster_whisper import WhisperModel

PORT = int(os.environ.get("SPEECH_PORT", "8899"))
STT_MODEL = os.environ.get("STT_MODEL", "tiny")
PIPER_BIN = os.environ.get("PIPER_BIN", "/home/meshtool/comms-tts/piper/piper")
PIPER_MODEL = os.environ.get(
    "PIPER_MODEL", "/home/meshtool/comms-tts/en_US-lessac-medium.onnx"
)

print(f"[speech] loading STT model {STT_MODEL} ...", flush=True)
MODEL = WhisperModel(STT_MODEL, device="cpu", compute_type="int8")
MODEL_LOCK = threading.Lock()
print("[speech] STT ready; TTS piper model:", PIPER_MODEL, flush=True)


def decode_audio(raw: bytes) -> tuple[np.ndarray, float]:
    """Decode any container to 16 kHz mono float32 PCM.
    NOTE: the bytes go through a temp FILE, not a pipe — ffmpeg cannot
    decode MP4 from a non-seekable pipe (the egress MP4s carry their
    moov index at the end of the file; over a pipe ffmpeg yields ~0
    samples and Whisper hears silence). As a file the same bytes
    decode to full PCM. Proved live: pipe 354 bytes vs file 416,844.
    """
    with tempfile.NamedTemporaryFile(suffix=".media", delete=False) as f:
        f.write(raw)
        tmp = f.name
    try:
        p = subprocess.run(
            ["ffmpeg", "-v", "error", "-i", tmp, "-ac", "1", "-ar", "16000",
             "-f", "s16le", "-"],
            capture_output=True, check=True,
        )
    finally:
        os.unlink(tmp)
    pcm = np.frombuffer(p.stdout, dtype=np.int16).astype(np.float32) / 32768.0
    return pcm, len(pcm) / 16000.0


def transcribe(raw: bytes) -> dict:
    pcm, duration = decode_audio(raw)
    with MODEL_LOCK:
        segments, info = MODEL.transcribe(pcm, beam_size=1, language="en")
        text = " ".join(s.text.strip() for s in segments)
    return {"text": text, "language": info.language, "duration": round(duration, 2)}


def synthesize(text: str) -> bytes:
    with tempfile.TemporaryDirectory() as d:
        wav_path = os.path.join(d, "out.wav")
        subprocess.run(
            [PIPER_BIN, "--model", PIPER_MODEL, "--output_file", wav_path],
            input=text.encode(), capture_output=True, check=True,
        )
        with open(wav_path, "rb") as f:
            return f.read()


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def _send_json(self, code: int, obj: dict):
        body = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path == "/health":
            self._send_json(200, {
                "ok": True,
                "stt": f"faster-whisper-{STT_MODEL}",
                "tts": "piper-en_US-lessac-medium",
            })
        else:
            self._send_json(404, {"ok": False, "error": "not_found"})

    def do_POST(self):
        length = int(self.headers.get("Content-Length", 0))
        body = self.rfile.read(length) if length else b""
        try:
            if self.path == "/stt":
                self._send_json(200, transcribe(body))
            elif self.path == "/tts":
                req = json.loads(body.decode() or "{}")
                text = (req.get("text") or "").strip()
                if not text:
                    self._send_json(400, {"ok": False, "error": "empty_text"})
                    return
                wav = synthesize(text)
                self.send_response(200)
                self.send_header("Content-Type", "audio/wav")
                self.send_header("Content-Length", str(len(wav)))
                self.end_headers()
                self.wfile.write(wav)
            else:
                self._send_json(404, {"ok": False, "error": "not_found"})
        except subprocess.CalledProcessError as e:
            self._send_json(500, {"ok": False, "error": "speech_failed",
                                  "detail": (e.stderr or b"").decode(errors="replace")[:300]})
        except Exception as e:
            self._send_json(500, {"ok": False, "error": "speech_failed", "detail": str(e)[:300]})


if __name__ == "__main__":
    ThreadingHTTPServer(("127.0.0.1", PORT), Handler).serve_forever()
