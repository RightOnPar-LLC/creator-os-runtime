# Agent Media Service (COMM-P4 — Agent voice)

Dw's order (Nov 30 ~23:33): *"install live kit install everything needed to
make our own rails do the talking."* This is the talking demo: the agent
hears (local STT), answers (local TTS), through the engine, over our own
rails.

## The loop (all real, no stubs)

```text
LiveKit audio room
  -> composite egress capture -> local faster-whisper STT (tiny, CPU int8)
  -> local Ollama engine (llama3.1:8b)
  -> MCP Capability Gateway -> real MCP tools/call (market/mesh_discover)
  -> local Piper TTS (en_US-lessac-medium)
  -> lk join-room --publish back into the room
```

## Subjects (queue group `comms-agent-media`)

| Subject | Purpose |
|---|---|
| `mesh.agent.media.listen` | Capture `window_secs` of room audio, STT it. Returns `{transcript, language, audio_secs, egress_id}`. |
| `mesh.agent.media.speak` | Piper TTS + publish the audio into the room. Returns `{audio_secs, ogg_bytes}`. |
| `mesh.agent.media.turn` | Full turn: listen → engine → gateway tool call → speak the grounded reply. |
| `mesh.mcp.call` | Gateway: `{server, tool, arguments, tenant_id}` → `{result, summary, audit_id}` or an honest error. |
| `mesh.mcp.audit.get` | Retrieve one audit record by `audit_id` from the `MESH_AUDIT` KV bucket. |

Events: `mesh.agent.media.listened` / `.spoke` / `.turned`,
`mesh.mcp.audit` (one per gateway call, allowed or denied).

## MCP Capability Gateway

Tool router + policy + audit in front of the existing MCP servers:

| Server | URL | Auth | Default-tenant allow-list |
|---|---|---|---|
| `market` | `https://market.meshtool.ai/mcp` | none (public tools) | `mesh_discover` |
| `memory` | `https://memory.meshtool.ai/mcp` | `MEMORY_MCP_TOKEN` (Bearer) | none |
| `devdesk` | `https://devdesk.meshtool.ai/mcp` | mesh key (Bearer) | none |

Policy is checked before any upstream call: a non-allow-listed tool
returns `policy_denied` and never reaches the server (so `mesh_signup`
can never mint an account through the gateway). A server whose
credential is not configured returns `upstream_auth_required` with the
exact env var and where it lives — the gateway never fakes the call.

Credential blocks (both need Dw's tap, neither is in this job):

- **memory**: `MEMORY_MCP_TOKEN` lives in the model-router's
  Cloudflare env, not on this VM.
- **devdesk**: a mesh key minted via the estate's approve-and-mint
  flow.

## Engine note: why local Ollama, not ai.meshtool.ai

The router's public `/v1/chat` requires a Cloudflare Turnstile bot
token on every call (verified in `~/projects/model-router/src/index.js`
and by a live 403 probe) — a headless service cannot mint one, and
bypassing a bot check is not on the table. The router runs its models
through a model host; on this VM that host is the local Ollama service
(`ollama.service`, `llama3.1:8b` / `granite4.1:8b`). The agent talks to
the same engine family locally: no cloud call, no credential invented.
If Dw later gives the agent a router credential, `MESH_ENGINE_URL` /
`MESH_ENGINE_MODEL` are the only two lines that change.

## Local speech (no cloud STT/TTS, ever)

`scripts/speech-server.py` (systemd `comms-speech.service`,
loopback `127.0.0.1:8899`) owns the models:

- STT: `faster-whisper` `tiny`, CPU int8, venv
  `/home/meshtool/comms-stt/.venv`.
- TTS: Piper binary + `en_US-lessac-medium.onnx`,
  `/home/meshtool/comms-tts/`.

The model stays warm in the daemon; the Rust service calls it over
HTTP (`/stt`, `/tts`, `/health`). Round-trip proved: Piper speaking
"What capabilities can you discover for me?" transcribes back
exactly through faster-whisper.

## LiveKit bridge details

- Room audio is captured with the P3-proven
  `StartRoomCompositeEgress` call (file output to the shared
  egress mount, then STT). No LiveKit SIP anywhere.
- TTS audio goes back in as a real participant: `lk join-room
  --publish <opus .ogg> --exit-after-publish`.
- A keeper participant (`lk join-room --publish-demo`) stays in the
  room during voice phases: an egress started with no publishers
  aborts after ~12s (P3 finding).
- Room state is owned by the room service; this service only reads it
  via `mesh.room.get` before touching a room.

## Install (house VM, proving ground — not prod)

```sh
# buckets
python3 scripts/setup-buckets.py            # creates MESH_AUDIT KV
# speech sidecar (already installed: venv + piper + voice)
sudo cp scripts/speech-server.py /home/meshtool/bin/
sudo cp comms-speech.service /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now comms-speech.service
# service
cargo build --release
sudo cp target/release/agent-media-service /home/meshtool/bin/
sudo cp comms-agent-media.service /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now comms-agent-media.service
```

## Verify

```sh
cargo test                                   # unit tests (no NATS needed)
python3 receipt-verify.py                    # full receipt, house VM only
```

Receipt: `RECEIPT-2026-11-30.md` in this directory.
