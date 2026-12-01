# Tasks: stablecoin balances

## 1. SSOT and generation

- [x] Add a `tokens` list to every chain in `data/chains.json` that has an
  official USDT or USDC: `{symbol, address, decimals}`; TRON reuses the
  contracts already present under `swap.tokens` through one list, not two.
- [x] `scripts/gen-ssot.mjs` validates each token: non-empty address in the
  chain's own format, `decimals` an integer 0..18, no duplicate symbol-address
  pair, and a symbol from the USDT/USDC set; it emits the list to
  `apps/site/chains.generated.js`.
- [x] `node scripts/gen-ssot.mjs --check` stays green; `data/vendor.lock.json`
  refreshed with `--vendor-lock`.
- [x] Tests: a token with a malformed address, a duplicate entry and a wrong
  decimals value each fail generation with a named error.

## 2. Key page (`/key/<hex>`)

- [x] EVM chains: append `eth_call` `balanceOf(address)` entries to the batch
  that already carries `eth_getBalance`/`eth_getTransactionCount`, one pair per
  stablecoin; decode the 32-byte result with the token decimals.
- [x] TRON: read `balanceOf(address)` through `triggerconstantcontract` with
  hex addresses and `visible:false`, as the wallet already does.
- [x] Solana: `getTokenAccountsByOwner` per mint, sum the ui amount. Both
  keyless RPCs refuse the indexed method (publicnode wants a personal token,
  the official host answers the browser with 403), so the row marks those
  stablecoins unavailable instead of zero; the read is implemented and
  test-covered for a provider that serves it.
- [x] TON: jetton balance through TonAPI for the USDT master.
- [x] Render non-zero amounts next to the native balance ("12.50 USDT"), never a
  zero for a failed read; count them in the USD total (USDT peg, USDC ticker).
- [x] Tests: the decoder, the zero/absent-token case, an error path and the USD
  total with a stablecoin amount.

## 3. Directories (`/private-keys/<chain>`, `/mnemonic-seeds/<chain>`)

- [x] `apps/site/balance-providers.js` gains the same token reads for one
  address set, batched the same way; both pages consume it without page-local
  copies. EVM and Solana ride one JSON-RPC batch; TRON token reads run only on
  the per-address path (≤5 addresses) because the coordinator batch endpoint
  answers native balances only, and the TON directory stays native-only because
  TonAPI has no bulk jetton endpoint. Both limits are recorded in `design.md`
  D2, and no path fans a page out to one request per address per token.
- [x] Rows show non-zero stablecoin amounts; the "has balance" counter counts an
  address funded only in USDT.
- [x] Tests: both providers against a stubbed `fetch`, a funded-only-in-USDT
  address, and a token error that leaves the native balance intact.

## 4. Docs and evidence

- [x] `docs/site-map/site-map-data.js` notes for `/key` and the two directories
  name the stablecoin balances.
- [x] `docs/changelog.md` gets the user-facing line under Unreleased.
- [x] `node scripts/ui-audit.mjs --serve` on the affected routes at
  375/768/1280 in both themes: 42 runs, 0 violations. A live provider read of a
  funded Ethereum address through the page's own module returns its USDC and
  USDT amounts in the same batch as the native balance; a rendered row with a
  real stablecoin amount cannot be produced on `/key` because the page derives
  addresses from the entered key, so that part is covered by the unit and
  provider tests rather than a screenshot.
