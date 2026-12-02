# Design: import one key for every supported network

## D1. Derivation is already multi-chain

`derive_report` returns an `addresses` list keyed by address id for the given
key and curve; the key page merges the secp256k1 and ed25519 reports into one
31-row table. The wallet only ever took the single row matching the chosen
chain. The import becomes: run the report for the key's curve, and for a raw
32-byte key also the ed25519 report (any 32 bytes are a valid ed25519 seed),
then for every chain in the wallet chain table pick the row whose `address_id`
matches — the same mapping `chainSpec` already holds. TON needs the existing
`ton.address(ed_pubkey)` step.

## D2. One entry per chain, duplicates counted

`addParsedEntry` already rejects a duplicate per chain. The all-networks import
walks the chain list, derives, and calls it per chain, collecting
`{added, skipped, failed:[{chain, reason}]}`. A failed chain is named and does
not abort the rest. The result is one summary line plus the existing entries
render.

## D3. UI

- The key tab's chain select gets `value="all"` as its first option and default
  (label "All supported networks"). Choosing a chain keeps the old behavior.
- A WIF ignores the chain choice for derivation (its version byte decides the
  address format) but the "all" option still derives the other chains from the
  same scalar; a specific chain choice with a WIF keeps today's single-derive
  path so the existing tests and habits still work.
- The seed tab gets the same `all` default, deriving one key per chain through
  the existing seed path; the chain select there stays for a single derivation.

## D4. What "all" means

Every chain in the wallet chain table that the derivation returns an address
for, with the same address format the single-chain import produces (so a later
unlock re-parses the stored entry unchanged). A chain with no row in the report
is listed in the summary as not derivable from this key, not silently dropped.
