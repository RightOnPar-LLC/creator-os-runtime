# aws-anchor (draft, NOT deployed, untested in AWS)

DevDesk #253. Spec: docs/specs/aws-receipt-anchor.md.

- `anchor-stack.yaml` CloudFormation: KMS Ed25519 key, Object Lock anchor bucket, locked CloudTrail bucket + multi-region trail with log validation, hourly Lambda (inline, ~1.7k chars) on EventBridge Scheduler. GOVERNANCE lock, 7 days by default. Compliance mode is a separate, deliberate change.
- `verify-anchor.mjs` offline check of one anchor against the KMS public key.
- `test.mjs` local tests (`node test.mjs`): 7 pass, no AWS needed.

The Lambda reads `GET /api/receipts/head` (added in src/routes/receipts.js on this branch). Merging this PR deploys the runtime, so it stays needs-human.

Can be created from the CloudFormation console (no CloudShell needed) once AWS finishes account verification. First deploy should be proven by hand: invoke once, verify the signature, check the head hash, then enable the schedule's daily replay.
