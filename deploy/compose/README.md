# Docker Compose — one-command start (COMM-P6)

`docker compose up` starts the whole MeshTool Communications Platform
on the house VM from cold: NATS, FreeSWITCH, LiveKit (+egress), all
seven Rust services (session, call, room, media, agent-media, data,
identity, gateway), the speech sidecar, Ollama, Postgres, Redis, and
the observability stack (Prometheus, Grafana, NATS + node exporters).

## Approach (honest record)

The compose services run the **live VM binaries via bind mounts** from
`/home/meshtool/bin` + `/home/meshtool/.config/comms` — the same
binaries the systemd units run — plus the same Docker images the
standalone containers already use. Nothing is rebuilt for compose and
no other phase's code was copied into this branch: the P3/P4/P5
service binaries were already installed in `/home/meshtool/bin` by
their own jobs, and the compose file only references them.

Networking is host mode for everything that binds loopback or the
tailnet IP today (NATS binds `100.114.162.107:4222`; every service
talks to `127.0.0.1:*` exactly as under systemd). Redis, Postgres and
the node exporter keep their current bridge mode with `127.0.0.1`-only
port mappings. No public ports.

## Cold test

```sh
# from the repo checkout on the house VM:
deploy/compose/cold-start.sh
```

What it does:

1. Preflight — the systemd platform must be fully up first.
2. Stops the systemd platform (`comms-*`, `freeswitch`, `nats`,
   `ollama`) and the standalone containers.
3. Confirms every platform port is free (no compose-into-conflict).
4. `docker compose up -d`, waits for the stack to settle.
5. Runs `cold-start-verify.py` — one answering check per service,
   including a real sipp call through compose FreeSWITCH and a
   `lk room list` against compose LiveKit.
6. `docker compose down`, then restores the systemd platform
   (the restore leg runs on EXIT, success or failure, so the VM is
   never left with the platform down).
7. Afterwards, re-run the identity receipt verifier for the final
   proof the platform is back:
   `/home/meshtool/agent-bus-venv/bin/python services/identity-service/receipt-verify.py`

## Files

- `docker-compose.yml` — the stack (project name `comms`).
- `cold-start.sh` — the stop → up → verify → down → restore cycle.
- `cold-start-verify.py` — the per-service answering checks
  (`--skip-sip` skips the live sipp leg).

## Notes

- The NATS container runs `nats:2.15.3` — the same version as the
  installed server — with `/etc/nats/nats.conf` and the live JetStream
  store dir bind-mounted. Only one NATS runs at a time.
- FreeSWITCH runs the source-built install at `/usr/local/freeswitch`
  (bind-mounted) in an `ubuntu:24.04` container, with
  `LD_LIBRARY_PATH` covering the source-built sofia-sip/spandsp libs
  in `/usr/local/lib` — plus 11 system libs the minimal image does
  not ship (libsqlite3, libfreetype, libcurl, libpcre, libspeex,
  libspeexdsp, libedit, libpng, libtiff, libjpeg, libodbc), each
  bind-mounted as one file from the host (found by `ldd` inside the
  container; host and image are both Ubuntu 24.04).
- The speech sidecar and the agent-media service shell out to
  `ffmpeg`. The host ffmpeg needs its whole Ubuntu lib tree, so both
  containers use the static build at `/home/meshtool/comms-ffmpeg/ffmpeg`
  (ffmpeg 7.0.2-static, johnvansickle.com, downloaded once, no package
  install). The agent-media service also gets its workdir, the
  egress-out dir, and the `lk` binary bind-mounted.
- Ollama runs `ollama/ollama:0.12.6` (already on the box) as the
  ollama uid (999:987) with the host model store bind-mounted, so
  nothing in it ends up root-owned for the systemd service.
- The speech sidecar runs under `python:3.12-slim-bookworm` (the same
  CPython 3.12 the host venv was built with) with the venv's
  site-packages on `PYTHONPATH`. The host venv's `bin/python` is a
  symlink to `/usr/bin/python3`, which does not exist in `ubuntu:24.04`
  — the first cold-test run proved that the hard way (container
  failed to start, restore ran clean).
- All images used here were already on the VM — the cold test pulls
  nothing new.
