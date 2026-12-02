# Exchange: a universal, non-custodial swap product

## Summary

A standalone exchange product built from the wallet's bricks: pick any asset on
any supported network, get a quote with a locked rate and a countdown, sign
locally, and receive the other asset — same chain through the chain's own
router, across chains through an aggregator. We never hold user funds, never
take custody of a deposit address, and never see a key. The same surface later
embeds into the wallet and can be white-labelled.

## Why

The owner's model: build bricks that each stand as a product and compose into
one wallet. The swap already exists as a TRON-only card; the research of
CCE.Cash and its peers shows the market shape (fixed/float rate, lock timer,
exception states, per-pair limits, public rate feed) and one thing not to copy:
their "non-custodial" claim hides a deposit address and third-party liquidity
while the service holds the funds. Our differentiator is the opposite — the
user's signature is the only thing that moves money.

## Scope of the first slices

1. **Catalog and quotes, any-to-any.** A public surface (`/exchange`) with the
   asset catalog from the SSOT (asset × network), a pair picker, and a quote:
   same-chain through the network's router (`getAmountsOut`-style), cross-chain
   through the chosen aggregator (Symbiosis, already measured). Quote shows
   route, expected and minimum received, fees, and a countdown; expiry forces a
   refresh. Read-only in this slice, no signing.
2. **Same-chain execution.** Approve (when needed) → swap, both reviewed and
   signed locally; the `amountOutMin` is the lock's guarantee. EVM chains use a
   V2-compatible router from the SSOT; TRON keeps SunSwap.
3. **Cross-chain execution.** Provider quote → the user signs the source-chain
   transaction → status tracking to completion, with the provider's own TTL.
4. **Exception states.** Under/over-payment and expiry modelled explicitly
   (the FixedFloat lesson), with what the user can do next.
5. **Revenue.** A per-swap fee we can charge without custody (a fee-aware
   router contract we deploy) plus provider partner fees; the design decides
   the split in D4.
6. **Product packaging.** The stand-alone page and rate feed, then the wallet
   embed and a white-label configuration.

## Non-goals

- Custody, deposit addresses, or holding a user's funds at any step.
- A KYC flow of our own: the product is a tool; screening obligations of any
  party we route through stay theirs.
- Fiat on/off-ramps.
- Token discovery outside the curated catalog.

## Constraints

- One quote abstraction behind both routes; the page never talks to a provider
  directly outside that abstraction.
- Every number is BigInt; the review shows the exact calldata that will be
  signed (the existing send/swap rule).
- The page works with `no-store` HTML and immutable fingerprinted assets like
  every other route; no new provider host outside the SSOT.
