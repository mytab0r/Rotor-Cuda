# Solana stablecoin balances without a provider key

## Summary

The Solana rows on `/key`, `/private-keys/solana` and `/mnemonic-seeds/solana`
show USDT and USDC as unavailable: every public Solana RPC refuses the indexed
`getTokenAccountsByOwner` without a personal token (measured 2026-12-01:
official host 403, publicnode `-32602 personal token`, ankr/llamarpc key
error, drpc/alchemy paid plan, solanatracker 401). Read the two token accounts
instead of searching for them: derive the associated token account (ATA) of
(owner, mint) locally and fetch it with the unindexed `getMultipleAccounts`,
which publicnode answers with `Access-Control-Allow-Origin: *`.

## Why

The ATA derivation is deterministic and needs no indexer: the address is a
program-derived address of the associated-token program. One batched read of
at most 100 accounts per request covers a 60-row directory page (120 accounts
in two calls), so the cost stays flat and no key or third party is added.

## Goals

1. `crates/rotor-wasm` exposes `solana_ata(owner, mint) -> base58`, built on
   the existing `sha2` and `ed25519-dalek` (the curve check is the PDA bump
   test), with vectors produced by `@solana/web3.js` pinned in tests.
2. `balance-providers.js` reads Solana stablecoin balances through
   `getMultipleAccounts` on the configured RPCs, verifies each returned
   account's program owner and mint, and reads the atomic amount at offset 64.
3. The key page and both directories use the same path; an absent account is a
   zero, a failed request is an honest error, nothing is invented.

## Non-goals

- Other SPL tokens or token discovery.
- A provider key, a proxy or a new third-party service.
- Sending Solana tokens.

## Constraints

- The core owns the crypto: no second ed25519 or sha256 implementation in JS.
- Base58 decode of the two inputs lives in `rotor-core` (one implementation).
- `web/public` copies and `data/vendor.lock.json` stay in sync; the wasm build
  is committed by `sh scripts/build-wasm.sh`.
