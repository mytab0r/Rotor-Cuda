# Import one key for every supported network

## Summary

Pasting a WIF or a 64-hex key currently forces a single chain (and a seed phrase derives one chain). A key is just 32 bytes: the wallet already derives every chain's address from it on the key page. Import for **all supported networks** by default, so one paste fills the portfolio across Bitcoin, the EVM chains, TRON, Solana, SUI, TON, XRP, LTC, DOGE, BCH and ZEC; a single-network import stays as an option.

## Why

The owner's expectation (and every wallet he compares us to): paste a key, see the whole wallet. Picking a chain first hides the other networks and makes the portfolio look empty.

## Scope

- The key tab's chain select gains **All supported networks** and makes it the default for both a WIF and a hex key; the specific-chain choice stays for people who want one row.
- Import runs the derivation core once per curve the wallet supports (secp256k1 and ed25519 for a raw 32-byte key; a WIF's own curve for a WIF), maps the returned addresses to the wallet chain table, and adds one vault entry per chain that yields an address.
- Duplicates per chain are skipped with a counted report ("3 keys added, 2 already in the vault"), never an error that loses the rest.
- The seed-phrase tab gains the same all-networks default, deriving through the existing per-chain paths.
- After the import the entries are grouped by chain as they are today, and the portfolio totals cover every chain the entry set reached.

## Non-goals

- Token discovery (only the native coin plus the SSOT stablecoins the wallet already reads).
- Changing how a stored entry is re-parsed on unlock.
- Sending from the extra chains that have no send path yet (the entries are watch-and-sign where the path exists).

## Constraints

- The key never leaves the browser; one password path; no second derivation.
- A chain whose address cannot be derived is reported and skipped, not guessed.
- The 44px control and field grammar stays; the select keeps its label.
