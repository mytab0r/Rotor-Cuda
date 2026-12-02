# Tasks: exchange product

## 1. Catalog and quotes (read-only surface)

- [x] `apps/site/exchange-core.js` (no DOM): catalog from the SSOT, pair
  legality, and the quote abstraction from design D1 with two adapters —
  same-chain router and (stub) cross-chain.
- [x] Same-chain adapter for TRON (SunSwap, reusing `wallet-swap.js` maths) and
  one EVM chain (V2-compatible router from the SSOT) as the proof of the
  abstraction.
- [x] `/exchange` page: pair pickers (asset + network on both sides), amount,
  quote with route/expected/minimum/fees and a countdown; expiry forces a
  refresh. Read-only, no signing, no key fields in this slice.
- [x] Tests: a legal pair quotes, an illegal pair answers "no route", the
  minimum is `getAmountsOut × (1 − slippage)` floored, the countdown expires,
  and the page renders 375/768/1280 with no overflow.

## 2. Same-chain execution

- [ ] Approve → swap for the token-in case, reviewed and signed locally; the
  review shows the exact calldata and the pinned minimum.
- [ ] Tests: the signed minimum equals the quoted minimum; a stale quote is
  refused; an approval is not repeated when the allowance suffices.

## 3. Cross-chain execution (Symbiosis)

- [ ] Adapter: quote → source-chain transaction the user signs → status steps
  to a terminal state; provider errors verbatim, no retry.
- [ ] Tests: quote shape, TTL from the provider, failed status stops, and no
  key material in any request.

## 4. Exceptions, revenue, packaging

- [ ] Exception model (under/over-payment, expiry) for the flows that can see
  them, with the FixedFloat-style codes recorded in the design.
- [ ] Revenue: cross-chain partner fee wired; same-chain fee deferred until a
  fee-aware router contract is reviewed (recorded in D4).
- [ ] Public rates/limits feed, wallet embed, and the white-label config.
