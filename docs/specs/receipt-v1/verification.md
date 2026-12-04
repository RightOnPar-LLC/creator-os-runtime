# Verification — normative

Every execution request goes through these checks **in this order**. The first failure refuses with its code.
A refusal runs nothing, reserves nothing, and is recorded as a ledger event (not an Execution Receipt).

| # | Check | Refusal |
|---|---|---|
| 0 | kill switch off | `kill_switch` |
| 1 | grant exists and token valid (existing `grant_verify`) | `grant_invalid` |
| 2 | grant status active, not revoked | `grant_revoked` |
| 3 | not expired | `grant_expired` |
| 4 | `scope.entitlement` present, requested right in `rights` | `right_not_held` |
| 5 | artifact bytes to run hash to `scope.entitlement.artifact_hash` | `artifact_mismatch` |
| 6 | that hash has an `artifact.record` receipt whose signature, `kid` and chain verify | `provenance_invalid` |
| 7 | if `requires_settlement`: provider event at `settlement_ref` is settled | `settlement_pending` |
| 8 | provider event not refunded or charged back | `settlement_reversed` |
| 9 | attenuation chain valid up to the root (existing grant engine) | `attenuation_invalid` |
| 10 | usage remaining: reserve 1 call (+ cents) under the grant and every grant above it, in one transaction | `usage_exhausted` |

Any check that cannot be completed (database down, provider unreachable, key not loaded) refuses with
`503 unavailable`. It never falls through to allow.

## After the checks

```
reserve (step 10, one txn) → execute → settle usage → issue Execution Receipt
```

- **completed:** settle the reserved usage, issue receipt `status: completed`.
- **failed / timed_out:** default is release the reservation (no usage charged) and issue receipt with that
  status and a reason. A grant may set charge-on-attempt later; v1 does not.
- If issuing the receipt fails after execution, the usage stays settled and the gap is logged as
  `receipt_issue_failed` for replay. Execution is never repeated to get a receipt.

## Settlement caching

Step 7 may use the provider webhook already received (the estate webhook pipeline, DevDesk #174) instead of
calling the provider live. A `refund` or `dispute` webhook flips the grant to `suspended`, which fails step 2
until resolved.

## Offline checks anyone can do

With `/.well-known/receipt-keys.json` a stranger can check an Artifact Record or Execution Receipt signature
and its chain without trusting the server. They cannot check a grant: grants are live runtime state (HMAC
`cog1.*` tokens), and that is on purpose.
