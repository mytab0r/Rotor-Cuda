# Design: exchange product

## D1. One quote abstraction over two route kinds

```
quote = {
  id, createdAt, ttlMs,
  from: { asset, network, amount },      // atomic strings
  to:   { asset, network, expected, minimum },
  route: { kind: "same-chain" | "cross-chain", path: [...assets], provider },
  fees: { network, provider, ours },
  build():   // same-chain: approve? + swap calldata with `minimum` pinned
  status()   // cross-chain: provider status steps
}
```

The page renders a quote through this object only; it never calls a router or a
provider directly, so a new chain or provider is an adapter, not a page change.

## D2. Catalog

Assets come from `data/chains.json` (native + the stablecoin contracts) plus a
curated list of router-listed tokens per chain once a chain is enabled. A pair
is legal only when both sides exist in the catalog and the route can price it;
"no route" is an explicit answer, never a zero.

### Verified router data (2026-12-02)

Live probes against the RPC hosts already in `data/providers.json`, not copied
into any page. `eth_call`/`triggerconstantcontract` are read-only.

| Network | Router | `wrapped` | Probe | Result |
| --- | --- | --- | --- | --- |
| BNB Chain (chain id 56) | `0x10ED43C718714eb63d5aA57B78B54704E256024E` | WBNB `0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c` | `eth_call` `factory()` (`0xc45a0155`) on `bsc-rpc.publicnode.com` | `0xca143ce32fe78f1f7019d7d551a6402fc5350c73` (PancakeSwap V2 factory) |
| BNB Chain | same router | same WBNB | `getAmountsOut(1e18, [WBNB, USDT])` with USDT `0x55d398326f99059fF775485246999027B3197955` (18) | `566040020154570853168` atomic = 566.040020154570853168 USDT |
| TRON mainnet | SunSwap V2 `TKzxdSv2FZKQrEqkKVgp5DcwEXBEKMg2Ax` | WTRX `TNUC9Qb1rRpS5CbWLmNMxXBjyFoydXjWFR` | `triggerconstantcontract` `getAmountsOut(100e6, [WTRX, USDT])` on `api.trongrid.io`, owner = the router hex address | `constant_result` = `28847387` atomic = 28.847387 USDT (TRON USDT `TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t`, 6) |

The TRON constant call rejects the all-zero owner (`REVERT opcode executed`);
the router's own existing account is the probe owner, and `getAmountsOut` does
not read `msg.sender`. A zero `constant_result` or a JSON-RPC error is surfaced
verbatim, never converted to a zero quote.

## D3. The lock is an honest minimum, not a promise

A same-chain quote is locked for `ttlMs` (default 60 s) by pinning
`amountOutMin` in the signed calldata: within the window the user is guaranteed
at least that minimum, and the UI counts down to expiry. A cross-chain quote
uses the provider's own TTL. On expiry the quote is refused and refreshed; the
review always shows the exact minimum that the signature binds.

## D4. Revenue without custody

- Cross-chain: the provider's partner fee (Symbiosis and peers support a fee
  parameter or a partner id); we take a configured bps there.
- Same-chain: a V2/V3 router cannot pay a third party, so charging a fee means
  a small fee-aware router contract we deploy (code, no custody) that swaps and
  forwards the fee bps to the configured recipient. Until that contract exists
  and is reviewed, same-chain swaps carry no fee — the design records this
  rather than hiding a fee inside the amount.

## D5. Cross-chain execution and exceptions

The user signs the source-chain transaction; the aggregator completes the
destination side. Status polling follows the provider's steps and ends in a
terminal state; a provider error is surfaced verbatim and never retried. The
exception model (under/over-payment, expiry) applies to the same-chain flow and
to any future deposit-based route; for the aggregator flow the provider owns
those states and we only display them.

## D6. Packaging

The surface ships as its own route (`/exchange`) with its own metadata and a
public rates/limits feed; the wallet later embeds the same component. A brand +
fee + recipient configuration makes the white-label a config, not a fork.
