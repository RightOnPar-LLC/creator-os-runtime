# Settlement — the money boundary

## The rule

The runtime is **capability escrow and policy enforcement**. Money custody stays with payment providers.

```
buyer ──pay──► provider (Square / Stripe / PayPal / MoonPay / x402) ──settle──► seller
                  │
                  └─ payment event ─► runtime: verify event → grant becomes ACTIVE
```

The runtime never:
- receives buyer funds
- stores payment credentials
- holds seller balances in real money
- calculates a balance that represents money owed to a seller
- pays sellers from a house account or wallet

Splitting a sale between provider and house (the adjustable 70/30) is done by the provider's own marketplace
feature (e.g. Stripe Connect, PayPal marketplace payouts), so the money never lands with RightOnPar first.

## How the existing MESH escrow fits (`escrow-keystone.md`, `src/escrow.js`)

The runtime already holds MESH on condition and captures it to a payee. That stays allowed **only while MESH
is a closed-loop credit**: prepaid, spent on calls, not redeemable for money. The keystone already refuses
`denom: "usd"` captures; this spec keeps that and adds:

- If MESH becomes redeemable or withdrawable for money or stablecoin (the open-loop direction), runtime
  escrow on MESH counts as holding value for others. Before that switch: either move those holds to a
  provider's escrow/marketplace product, or get counsel's written sign-off on the exact flow. Until one of
  those is done, runtime escrow stays MESH-closed-loop only.
- Turning on redemption is a `needs-human`, two-signature change (owner + Drew, per the money-out rule).

This is an engineering boundary, not a legal opinion. Counsel decides the legal treatment of the actual flow.

## settlement_ref format

`<provider>:<provider_event_id>`, e.g. `square:pay_abc123`. The runtime stores the pointer and the verified
state (`settled | pending | reversed`), never an amount it controls.
