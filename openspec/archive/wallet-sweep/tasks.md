# Tasks: wallet sweep

## 1. Planner (no DOM, testable)

- [x] `apps/site/wallet-sweep.js`: `planChain(snapshot)` per design D1 —
  token steps first, fee pool with the 20 % buffer, native remainder, explicit
  refusals (fees exceed balance, remainder below the minimum send, zero token).
- [x] `formatPlan(plan)` for the review: per-step amount, fee, remainder, and
  the refusal text when the plan cannot run.
- [x] Tests: a single token, two tokens, TRX-only, a native balance that cannot
  cover two token fees, a zero remainder, a token with no SSOT contract (must
  be reported, not swept), and the ordering invariant (tokens before native).

## 2. Relay route (coordinator)

- [x] `POST /api/v1/relay/<chain>` per design D3: SSOT chain allowlist, EVM
  `eth_sendRawTransaction`, TRON `wallet/broadcasthex`, 200 KB cap, rate limit,
  no payload logging, provider answer verbatim.
- [x] Tests: unknown chain 400, oversize 413, rate limit, EVM forward, TRON
  forward, provider rejection surfaced, no secret or body in errors/logs.

## 3. Sweep card in the wallet

- [x] Card for an unlocked vault entry: destination address (per-chain format
  validation), chain checkboxes (only chains the entry has an address for),
  arm for mainnet, "Plan sweep" → review → confirm.
- [x] Execution per design D2: sequential, receipt wait, per-chain stop on
  failure, hashes and statuses in a result table; nothing retried.
- [x] The page states once that the key stays in the tab and that the server
  only relays signed bytes.
- [x] Tests: the review refuses without arm, a failed chain stops the rest of
  that chain, a destination of the wrong format is refused, no key material in
  any request body.

## 4. Docs and gates

- [x] `docs/site-map` note for `/cabinet/wallet`, `docs/changelog.md` line, and
  the admin changelog note for the relay route.
- [x] Rendered check 375/768/1280 and `ui-audit --serve` green; revert tier and
  a precise mutant; independent review by a second model.
