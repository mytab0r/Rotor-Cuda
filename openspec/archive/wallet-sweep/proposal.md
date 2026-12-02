# Sweep a wallet to one address (EVM + TRON)

## Summary

One page in the cabinet wallet that moves everything an imported key holds on
the supported networks — the native coin and the USDT/USDC stablecoins — to one
destination address, with the fees planned up front, a single review of what
leaves and what arrives, and local signing. The private key never leaves the
browser: the server only estimates fees/prices and relays already-signed bytes.

## Why

Moving all funds by hand means one transaction per coin per chain, and every
hand-computed "amount minus fee" is a chance to strand the leftovers or to leave
too little gas for the token transfers. A sweep plans the whole set once, in the
right order (tokens first, native last), and shows the arithmetic before
anything is signed.

## Decisions already made

- **No server-side key intake.** A `hex`/`WIF` posted to an endpoint would make
  the coordinator the one place where keys can be lost or stolen (logs, memory,
  TLS termination, host compromise, backups) and would contradict the
  "key never leaves the browser" claim the wallet is sold on. The same UX is
  kept in the page: the key is already in the local vault, or is imported there
  first through the existing flow.
- **The server relays, it does not sign.** A new coordinator route forwards a
  signed raw transaction to the chain's SSOT provider, so the provider sees the
  coordinator's address, not the user's — the anonymity the owner asked for
  without custody.

## Scope of the first slice

- EVM mainnets we already send on (Ethereum, BNB Chain, Arbitrum, Optimism,
  Base, Polygon, Avalanche, zkSync) and TRON mainnet; testnets are out.
- Everything the sweep moves is the native coin plus the USDT/USDC contracts in
  `data/chains.json`; a token outside the SSOT is not discovered in this slice
  and the page says so instead of pretending the balance is complete.
- Solana, TON and Bitcoin sending come later: they have no send path yet.

## Non-goals

- Custody, server-side signing or key transport (see above).
- Token discovery or an indexer.
- Sweeping a Bitcoin-family UTXO wallet (coin selection and change are their own
  problem).
- Bridging or swapping during a sweep.

## Constraints

- One review for the whole sweep; the arm gate stays for mainnet; the existing
  fee caps and per-transaction rules apply unchanged.
- A failed broadcast stops that chain and is reported verbatim; nothing is
  retried.
- Amounts and fees are BigInt end to end through `RotorAmount`.
