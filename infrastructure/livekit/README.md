# LiveKit — COMM-P3 Video path (house VM install)

Self-hosted LiveKit server + egress, Docker on the house VM. Open
source, no money, no external account. WebRTC SFU only.

## What runs

| Container | Image | Purpose |
|---|---|---|
| `livekit` | `livekit/livekit-server:v1.8.4` | WebRTC SFU, HTTP `127.0.0.1:7880` |
| `livekit-egress` | `livekit/egress:v1.8.4` | Room-composite recording → file |
| `comms-redis` | `redis:7-alpine` | psrpc message bus (egress requires it) |

All three `--restart unless-stopped`. All ports loopback/internal:
LiveKit HTTP is bound to `127.0.0.1` (`--bind 127.0.0.1`); RTC TCP
7881 + UDP 50000–50099 bind the host's interfaces, and the VM has no
public interface (loopback, tailnet, docker bridges only). Redis is
published on `127.0.0.1:6379` only. **No LiveKit SIP is installed**
(it needs Internet-accessible SIP ports; whether it later absorbs
FreeSWITCH's role is decided later). No public ports.

## Config (live, on the VM — secrets stay there)

- `/home/meshtool/.config/comms/livekit-keys` (0600) — the API
  key/secret, generated on the VM. Never in the repo, never in chat.
- `/home/meshtool/comms-livekit/livekit.yaml` (0600) — server config.
- `/home/meshtool/comms-livekit/egress.yaml` (0600, owned by the
  egress uid 1001 inside the container) — egress config.
- `/home/meshtool/comms-media/egress-out/` — egress file output dir
  (shared mount: container `/out`).
- `/home/meshtool/comms-redis/data/` — Redis append-only data.

Example configs (same shape, placeholder keys) live in this directory
as `livekit.yaml.example` / `egress.yaml.example`.

## Run commands (as run on the VM)

```sh
# Redis first (egress panics without the psrpc bus; the server needs it too)
docker run -d --name comms-redis --restart unless-stopped \
  -p 127.0.0.1:6379:6379 \
  -v /home/meshtool/comms-redis/data:/data \
  redis:7-alpine redis-server --appendonly yes --bind 0.0.0.0 --protected-mode no

# LiveKit server (host networking + --bind loopback so HTTP is loopback-only)
docker run -d --name livekit --restart unless-stopped --network host \
  -v /home/meshtool/comms-livekit/livekit.yaml:/etc/livekit.yaml:ro \
  livekit/livekit-server:v1.8.4 --config /etc/livekit.yaml --bind 127.0.0.1

# Egress (entrypoint drops args: config comes via EGRESS_CONFIG_FILE)
docker run -d --name livekit-egress --restart unless-stopped --network host \
  -e EGRESS_CONFIG_FILE=/etc/egress.yaml \
  -v /home/meshtool/comms-livekit/egress.yaml:/etc/egress.yaml:ro \
  -v /home/meshtool/comms-media/egress-out:/out \
  livekit/egress:v1.8.4
```

Gotchas proved during install:

- Egress v1.8.4 **requires Redis** — without a `redis:` section it
  panics in `NewRedisMessageBus` (nil pointer). The server needs the
  same Redis or it cannot reach egress over psrpc.
- The Redis container must run `redis-server --bind 0.0.0.0
  --protected-mode no`: with `--bind 127.0.0.1` the Docker port
  forward (which arrives on the container's eth0, not its loopback)
  is reset. Loopback-only exposure is enforced by the host-side
  `-p 127.0.0.1:6379:6379` mapping instead.
- The egress container runs as uid 1001, so its config file must be
  owned by 1001 (0600) and the `/out` dir writable by it.
- LiveKit API tokens need the full admin `video` grants claim; a bare
  iss/sub token is rejected 401 "permissions denied".
- `lk` (livekit-cli) v2.20.1 file publishing (`--publish` with a
  `.h264`/`.ivf` file) fails on valid files with `unsupported h26x
  streaming format`. The receipt therefore publishes the real Opus
  audio file (`.ogg` works) plus `lk`'s `--publish-demo` video track
  (a real generated VP8 simulcast track, not a stub).

## Test tooling (VM)

- `lk` v2.20.1 at `/home/meshtool/build/lk` (release binary).
- Test media at `/home/meshtool/comms-media/test/`:
  `test-audio.ogg` (8s Opus sine), `test-video.h264`,
  `test-video.ivf` (kept for reference; see the lk note above).
