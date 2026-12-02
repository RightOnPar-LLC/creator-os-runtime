# Worlds trifecta verifier

One command, one pin. Three legs must agree or the door stays shut.

```sh
node worlds/trifecta/verify.js [--pin <sha>] [--expect-pin <sha>] [--port 18711]
node worlds/trifecta/rollback.js [--pin <sha>] [--port 18711]
```

## Legs

1. **Code** — manifests + receipt chain at the pin, read from git
   (`git show <pin>:…`). Never from the working tree.
2. **Running** — the `worlds-status` systemd user service on this box:
   active, MainPID alive, process cwd is this repo.
3. **Live** — `GET /worlds/status` on the loopback service returns the pin,
   the manifest hash, and the chain head.

Plus a disk cross-check: the working tree's manifests/chain must match the
pin too, so an uncommitted edit is drift, not a silent live change.

## Outcomes

- `TRIFECTA PASS pin=<sha>` — all three legs agree. The pin is recorded as
  the last good pin at `$WORLDS_CONFIG/last-good-pin.json`.
- `TRIFECTA FAIL pin=<sha>` + one `MISMATCH:` line per disagreement, exit 1.

Forced-mismatch proof: `node worlds/trifecta/verify.js --expect-pin 0000000000000000000000000000000000000000`
fails on the pin leg; editing one manifest in the working tree fails on the
manifest leg (see `worlds/hardening/check-drift.js`, which does exactly that
and restores the file).

## Rollback

`rollback.js` restores only the world definition
(`worlds/manifests`, `worlds/receipts`, `worlds/keys`) from the last good
pin (or `--pin`), restarts the service, and runs the verifier — exit 0
only when the verifier PASSES at the pin. The tools themselves
(`worlds/trifecta`, `worlds/hardening`, `worlds/service`) are never rolled
back, so a rollback cannot strand the operator without a verifier.

## Shared state

`state.js` is the single definition of the manifest hash and chain head
used by the verifier, the rollback tool, and the status service.
