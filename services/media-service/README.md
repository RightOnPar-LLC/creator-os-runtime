# Media Service — COMM-P3 Video path (recording/egress)

NATS request/reply microservice for the MeshTool Communications Platform.
Recording/egress for rooms, via real LiveKit egress. It is **not** a
fake: start calls LiveKit `StartRoomCompositeEgress`, stop calls
`StopEgress`, and the finished file is moved into the existing
`MESH_MEDIA` object store.

## Layout

```text
creator-os-runtime/
  services/media-service/       this crate (binary `media-service`)
  services/room-service/        rooms (companion service)
  infrastructure/livekit/       LiveKit install notes + example configs
```

## Recording object

```json
{
  "recording_id": "uuid",
  "room_id": "uuid",
  "tenant_id": "default",
  "egress_id": "EG_...",
  "state": "recording",
  "object_key": "recordings/<recording_id>.mp4",
  "size_bytes": 3096741,
  "error": null,
  "created_at": "...",
  "updated_at": "..."
}
```

States: `recording` → `stopped` → `ready` | `failed`. `object_key`
and `size_bytes` are set only on `ready`. Recordings are tracked in
memory while in flight; the durable artifact is the finished file in
`MESH_MEDIA`. A service restart loses in-flight recordings (they can
be re-started); finished recordings survive in the object store.

## Subjects

Commands — request/reply, queue group `comms-media-service`:

| Subject | Request | Reply |
|---|---|---|
| `mesh.media.record.start` | `{room_id, tenant_id?}` (room must exist; one active recording per room) | `{ok, recording}` / `{ok:false, error}` |
| `mesh.media.record.stop` | `{recording_id}` | `{ok, recording}` (state `stopped`) |

The stop reply returns as soon as the egress is stopped. The proof
that the file landed is the event:

| Event | When |
|---|---|
| `mesh.media.recording.ready` | finalize completes: `{ok, recording}` — `ok:false` + `recording.error` when the finalize failed, never silent |

Finalize (background, after stop): poll the egress status until
`EGRESS_COMPLETE` (or `FAILED`/`ABORTED`), wait for the output file
to exist and stop growing, read it, put it into `MESH_MEDIA` as
`recordings/<recording_id>.mp4`, mark ready, emit the event.

## Egress notes (proved on the VM)

- File output: the egress container mounts the host dir
  `/home/meshtool/comms-media/egress-out` at `/out`; the service
  passes `filepath: /out/<recording_id>.mp4` and reads the same file
  back from the host dir.
- `file_type` is deliberately omitted from the egress request: the
  JSON string `"WEBM"` is not accepted (the server echoes
  `DEFAULT_FILETYPE` and writes MP4 anyway). The proven default is
  MP4 (H.264 + AAC room composite).
- An egress started with no publishers in the room aborts after ~12s
  with `Start signal not received` (error 412). The verifier joins
  publishers first and keeps them live for the whole recording window.

## Receipt

Covered by the room service's receipt verifier
(`services/room-service/receipt-verify.py a|b`) and the shared receipt
`services/room-service/RECEIPT-2026-11-30.md`.
