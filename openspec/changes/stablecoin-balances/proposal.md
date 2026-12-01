# Stablecoin balances on key and directory pages

## Summary

The key page and the private-key/mnemonic directories read the native balance of
each chain address only. A funded address whose money sits in USDT or USDC
shows as empty. Add the USDT and USDC balance of the same address on every
supported network that has an official contract, and count those amounts in the
USD totals with the same $1.00 peg the cabinet wallet already uses.

## Why

The stablecoins are the money most users actually hold on TRON, Ethereum, BNB
Chain and the L2s. Deriving an address and seeing "0 TRX" while the wallet holds
50 USDT makes the calculator look broken, and it inflates the "no balance"
share of the database. The contract addresses are stable and public, so this is
a read-only addition with no new custody.

## Goals

1. One token list per chain in the SSOT (`data/chains.json`), validated by
   `scripts/gen-ssot.mjs` and emitted to `apps/site/chains.generated.js`.
2. `/key/<hex>` shows non-zero USDT/USDC amounts on the chain rows, next to the
   native balance, and counts them in the USD total.
3. The private-key and mnemonic directories show the same amounts per address
   row through the shared `balance-providers.js` fetchers.
4. A failed token read is an honest error, never a zero balance.

## Non-goals

- Arbitrary token discovery or an indexer; only the curated USDT/USDC list.
- Other stablecoins (DAI, FDUSD, PYUSD) in this slice.
- Signing or transferring tokens; the wallet send flows already exist.
- Testnets beyond what the providers can answer.

## Constraints

- Contract addresses come from the official issuer documentation, verified by a
  live call to the provider used at runtime, and live in one SSOT file.
- No new provider keys where a keyless endpoint exists; a provider that needs a
  key is skipped rather than shipped half-working.
- The page cost stays flat: the EVM token reads ride the JSON-RPC batch that
  already asks for the native balance.
