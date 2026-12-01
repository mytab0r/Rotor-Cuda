# Tasks: stablecoin balances

## 1. SSOT and generation

- [ ] Add a `tokens` list to every chain in `data/chains.json` that has an
  official USDT or USDC: `{symbol, address, decimals}`; TRON reuses the
  contracts already present under `swap.tokens` through one list, not two.
- [ ] `scripts/gen-ssot.mjs` validates each token: non-empty address in the
  chain's own format, `decimals` an integer 0..30, no duplicate symbol-address
  pair, and a `stablecoin` flag only on USDT/USDC; it emits the list to
  `apps/site/chains.generated.js`.
- [ ] `node scripts/gen-ssot.mjs --check` stays green; `data/vendor.lock.json`
  refreshed with `--vendor-lock`.
- [ ] Tests: a token with a malformed address, a duplicate entry and a wrong
  decimals value each fail generation with a named error.

## 2. Key page (`/key/<hex>`)

- [ ] EVM chains: append `eth_call` `balanceOf(address)` entries to the batch
  that already carries `eth_getBalance`/`eth_getTransactionCount`, one pair per
  stablecoin; decode the 32-byte result with the token decimals.
- [ ] TRON: read `balanceOf(address)` through `triggerconstantcontract` with
  hex addresses and `visible:false`, as the wallet already does.
- [ ] Solana: `getTokenAccountsByOwner` per mint, sum the ui amount.
- [ ] TON: jetton balance through TonAPI for the USDT master.
- [ ] Render non-zero amounts next to the native balance ("12.50 USDT"), never a
  zero for a failed read; count them in the USD total at $1.00.
- [ ] Tests: the decoder, the zero/absent-token case, an error path and the USD
  total with a stablecoin amount.

## 3. Directories (`/private-keys/<chain>`, `/mnemonic-seeds/<chain>`)

- [ ] `apps/site/balance-providers.js` gains the same token reads for one
  address set, batched the same way; both pages consume it without page-local
  copies.
- [ ] Rows show non-zero stablecoin amounts; the "has balance" counter counts an
  address funded only in USDT.
- [ ] Tests: both providers against a stubbed `fetch`, a funded-only-in-USDT
  address, and a token error that leaves the native balance intact.

## 4. Docs and evidence

- [ ] `docs/site-map/site-map-data.js` notes for `/key` and the two directories
  name the stablecoin balances.
- [ ] `docs/changelog.md` gets the user-facing line under Unreleased.
- [ ] Rendered check at 375/768/1280 against a live address with USDT, no
  horizontal overflow, rows level.
