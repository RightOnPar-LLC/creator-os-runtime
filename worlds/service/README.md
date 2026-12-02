# Worlds status service

The minimal worlds-owned surface the trifecta verifier observes. It is the
only long-running worlds service in Phase 0, and it is the restart test's
target. Loopback-only (`127.0.0.1:18711`), no dependencies, no secrets, no
database. It serves only public world state: pin, manifest hash, chain head,
chain validity, town + cube names/statuses, and the public example manifests.

## Install (house VM, once)

```sh
cp worlds/service/worlds-status.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now worlds-status
systemctl --user status worlds-status
curl -s http://127.0.0.1:18711/worlds/health
```

`Restart=always` + `RestartSec=2`: a kill is followed by a restart, proved
by `worlds/hardening/check-restart.js`. User lingering is already on for
`meshtool`, so the service survives logout.

## Endpoints

- `GET /worlds/health` — `{ ok, pin }`
- `GET /worlds/status` — pin, manifest hash, chain head, chain validity, town, cubes
- `GET /worlds/manifests/<town-one|cube-alpha|cube-beta|gateway-to-town-one>` — the public manifest

Everything else is 404. There is no `/worlds/keys` route and no route that
serves config, receipts, or repo paths — keys and internals are never served
(see `worlds/hardening/check-signed-out.js`).
