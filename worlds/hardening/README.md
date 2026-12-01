# Worlds hardening suite

One command runs all seven checks; each prints `CHECK n <name>: PASS/FAIL`
with the evidence line. Exit 0 only when all seven pass.

```sh
node worlds/hardening/run-all.js
```

Each check is also runnable on its own (`node worlds/hardening/check-*.js`,
except check 3, which runs under Bun — see below). A run log is written to
`worlds/hardening/proof/last-run.json`.

## The seven checks

1. **restart** — SIGKILL the worlds-status service's MainPID; systemd
   `Restart=always` must bring it back and `/worlds/health` must answer
   with the same pin. Phase 0 has exactly one worlds-owned long-running
   service (worlds-status); no live estate service is ever a kill target.
2. **keys** — mint cube-gamma, gate ALLOWED, revoke it, gate DENIED, and
   cube-alpha's gate still ALLOWED. On later runs the revoked state is
   re-proved instead of re-minting (mint refuses a name already in the
   registry by design).
3. **payment-gate** — no money moves without Dw's tap. Runs under **Bun**:
   `src/payments.js` only loads under Bun (`Bun.env` in `src/config.js`)
   and `src/db.js` exits without `DATABASE_URL`. The runner sets a dummy
   URL pointing at 127.0.0.1:5432, where nothing listens; `validateOffer`
   is pure and never touches the DB, so no connection is ever attempted.
   The check calls the real `validateOffer` three ways (no offer, forged
   wrong amount, forged wrong recipient — all refused) and refuses a
   worlds purchase with no Dw approval, proving the refusal in a signed
   receipt on its own hardening chain
   (`worlds/hardening/proof/payment-gate-chain.jsonl`). $0 moved, no
   wallet signed, no PayRail call.
4. **receipt-chain** — verify the foundation proof chain offline end to
   end, then tamper seq 2 in a /tmp copy and prove the verifier catches it
   and names the seq. The proof chain file is never modified.
5. **signed-out** — unauthenticated HTTP (no credentials, no cookies, no
   auth headers) against the public face: public endpoints 200 with no
   forbidden strings and no cookies; key/receipt/config paths 404; the
   status lists only town-one + cube-alpha/cube-beta. **Scope note: this
   is the HTTP version. The clean signed-out BROWSER leg is still open —
   a generic subagent has no live browser. This check does not claim it.**
6. **drift** — edit cube-alpha's grid in the working tree, prove the
   trifecta verifier flags the manifest mismatch in one run, restore the
   file (finally block), prove the verifier PASSES again.
7. **rollback** — drift one manifest, prove the verifier FAILS, run the
   one-command `worlds/trifecta/rollback.js`, prove the verifier PASSES
   again and the file bytes are identical to pre-drift.
