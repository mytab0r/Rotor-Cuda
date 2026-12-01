# Tasks: Solana stablecoin balances without a provider key

## 1. Core and WASM

- [x] `crates/rotor-core/src/base58.rs` gains a plain `decode` (no checksum);
  the existing `decode_check`/`decode_wif`/`decode_ripple` keep their paths.
- [x] `crates/rotor-wasm` exports `solana_ata(owner_ptr, owner_len, mint_ptr,
  mint_len)` returning a JSON `{ "address": "<base58>" }` or `{ "error": … }`;
  derivation is `findProgramAddress` over the ATA program with the curve test
  from `ed25519-dalek`.
- [x] Tests: the four vectors in `design.md` D1 reproduce exactly; a malformed
  base58 input returns an error, not a panic.
- [x] `sh scripts/build-wasm.sh`; both JS wasm tests pass; the built
  `apps/site/rotor_wasm.wasm` is committed.

## 2. Provider

- [x] `balance-providers.js`: `solanaTokenReads` derives each ATA through the
  wasm module, chunks `getMultipleAccounts` at 100 accounts, verifies program
  owner and mint, decodes the u64 at offset 64 with the SSOT decimals; `null`
  is zero, a bad account is an error.
- [x] The existing Solana native path is unchanged; a failed token read never
  changes the native balance.
- [x] Tests (stubbed fetch): derived addresses are requested, a 120-account
  page becomes two requests, wrong mint and wrong program owner are errors,
  `null` is zero, an RPC error is an error for that token only.

## 3. Pages and docs

- [x] `/key`, `/private-keys/solana`, `/mnemonic-seeds/solana` show the amounts
  through the shared renderer; no page-local code.
- [x] `docs/site-map/site-map-data.js` notes stop saying Solana is native-only;
  `docs/changelog.md` gains the user line; the archived
  `stablecoin-balances` design note about Solana is superseded here.
- [x] Rendered check: `ui-audit --serve --routes key,mnemonic-seeds/solana` at
  375/1280 is green, and a live read through the page's own provider decoded
  1 972 502.78 USDC and 3 617.84 USDT for a real address. A funded row cannot
  be produced on `/key` because the page derives addresses from the entered
  key; the rendering itself is the shared stacked line covered by the
  `stackedProbe` and the provider tests.
