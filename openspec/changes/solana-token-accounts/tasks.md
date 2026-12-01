# Tasks: Solana stablecoin balances without a provider key

## 1. Core and WASM

- [ ] `crates/rotor-core/src/base58.rs` gains a plain `decode` (no checksum);
  the existing `decode_check`/`decode_wif`/`decode_ripple` keep their paths.
- [ ] `crates/rotor-wasm` exports `solana_ata(owner_ptr, owner_len, mint_ptr,
  mint_len)` returning a JSON `{ "address": "<base58>" }` or `{ "error": … }`;
  derivation is `findProgramAddress` over the ATA program with the curve test
  from `ed25519-dalek`.
- [ ] Tests: the four vectors in `design.md` D1 reproduce exactly; a malformed
  base58 input returns an error, not a panic.
- [ ] `sh scripts/build-wasm.sh`; both JS wasm tests pass; the built
  `apps/site/rotor_wasm.wasm` is committed.

## 2. Provider

- [ ] `balance-providers.js`: `solanaTokenReads` derives each ATA through the
  wasm module, chunks `getMultipleAccounts` at 100 accounts, verifies program
  owner and mint, decodes the u64 at offset 64 with the SSOT decimals; `null`
  is zero, a bad account is an error.
- [ ] The existing Solana native path is unchanged; a failed token read never
  changes the native balance.
- [ ] Tests (stubbed fetch): derived addresses are requested, a 120-account
  page becomes two requests, wrong mint and wrong program owner are errors,
  `null` is zero, an RPC error is an error for that token only.

## 3. Pages and docs

- [ ] `/key`, `/private-keys/solana`, `/mnemonic-seeds/solana` show the amounts
  through the shared renderer; no page-local code.
- [ ] `docs/site-map/site-map-data.js` notes stop saying Solana is native-only;
  `docs/changelog.md` gains the user line; the archived
  `stablecoin-balances` design note about Solana is superseded here.
- [ ] Rendered check at 375/768/1280 with a funded Solana row (synthetic), no
  overflow, and `ui-audit --serve` green.
