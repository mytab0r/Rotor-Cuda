# Design: stablecoin balances

## D1. The token list lives in the chain SSOT

`data/chains.json` gains `tokens: [{symbol, address, decimals}]` on every chain
that has a stablecoin. `scripts/gen-ssot.mjs` validates each entry (address
format per family, `decimals` an integer 0..18, no duplicate pair) and emits it
into `apps/site/chains.generated.js` as `RotorChains.bySlug[slug].tokens`.
TRON's list is the same one the swap already uses (`swap.tokens`); the generator
emits the addresses from that list into `tokens` rather than a second copy, so a
contract change edits one line.

Addresses verified 2026-12-01 against Circle's USDC page
(<https://developers.circle.com/stablecoins/usdc-contract-addresses>) and
Tether's supported-protocols page (<https://tether.to/en/supported-protocols/>),
then called live through the provider the page uses (`eth_call`
`decimals`/`totalSupply`/`balanceOf`, TRON `triggerconstantcontract` with
`visible:false` and hex addresses, Solana `getAccountInfo`, TonAPI jetton).

| chain | token | address | decimals | issuer source |
|---|---|---|---|---|
| ethereum | USDC | 0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48 | 6 | Circle |
| ethereum | USDT | 0xdAC17F958D2ee523a2206206994597C13D831ec7 | 6 | Tether |
| bnb | USDT | 0x55d398326f99059fF775485246999027B3197955 | 18 | Binance-Peg (on-chain name "Tether USD"); Tether does not publish the address |
| bnb | USDC | 0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d | 18 | Binance-Peg; Circle does not list BNB Chain |
| arbitrum | USDC | 0xaf88d065e77c8cC2239327C5EDb3A432268e5831 | 6 | Circle (native) |
| optimism | USDC | 0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85 | 6 | Circle (native) |
| base | USDC | 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913 | 6 | Circle |
| polygon | USDC | 0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359 | 6 | Circle (native) |
| avalanche | USDC | 0xB97EF9Ef8734C71904D8002F8b6Bc66Dd9c48a6E | 6 | Circle (native) |
| avalanche | USDT | 0x9702230A8Ea53601f5cD2dc00fDBc13d4dF4A8c7 | 6 | Tether |
| zksync | USDC | 0x1d17CBcF0D6D143135aE902365D2E5e2A16538D4 | 6 | Circle |
| tron | USDT | TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t | 6 | Tether |
| tron | USDC | TEkxiTehnzSmSe2XqrBj4w32RUN966rdz8 | 6 | on-chain only (Circle does not list TRON); already the swap's contract |
| solana | USDC | EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v | 6 | Circle |
| solana | USDT | Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB | 6 | Tether |
| ton | USDT | EQCxE6mUtQJKFnGfaROTKOt1lZbDiiX1kCixRv7Nw2Id_sDs | 6 | Tether |
| sepolia | USDC | 0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238 | 6 | Circle |

Excluded on purpose:

- Bridged USDC.e on arbitrum/optimism/polygon/avalanche: they coexist with the
  native token and would double-count the same money in the USD total.
- USDT on arbitrum, optimism, base, polygon and zksync: Tether does not publish
  an address for those chains; we do not ship an address the issuer does not
  stand behind.
- USDC on TON: Circle does not list it.
- Testnets other than sepolia: no issuer contract exists.

The two Binance-Peg entries are the exception the wording above allows: the
canonical token on BNB Chain, already the contract the wallet's BEP-20 send path
tells users to paste, with `decimals: 18` rather than 6. The design note records
the issuer, so nobody later "fixes" 18 to 6.

## D2. Reads ride the requests the pages already make

- **EVM (all eight chains + sepolia)**: the key page's `evmBatch` already sends
  `eth_getBalance` and `eth_getTransactionCount` in one JSON-RPC batch; one
  `eth_call` per token joins that batch, with `balanceOf(address)` calldata
  built locally. `balance-providers.js` batches the same way for the
  directories. A token read never adds a request.
- **TRON**: one `triggerconstantcontract` per token with `visible:false` and
  hex-encoded `balanceOf`, exactly as `wallet-tron.js` does for `allowance`.
- **Solana**: `getTokenAccountsByOwner` filtered by mint, one call per token,
  summed from `uiAmountString`.
- **TON**: one TonAPI call for the USDT jetton balance of the address.
- Chains without a token list make no extra call.

A token call that fails sets an error for that token only; the native balance
stays whatever it was, and the row shows the token as unavailable instead of
zero.

A consumer that reads only the native balance can opt out
(`fetchProvider(meta, addresses, { tokens: false })`): the cabinet wallet's
top-assets table does, because it owns its stablecoin rows through a separate
read and its total must never wait for or depend on a token call. The
directories and the key page keep the default (tokens on).

The directory batch is bounded by what each endpoint accepts. The coordinator's
`/api/v1/chain/tron/addresses` answers native balances only and takes no
contract argument, and TonAPI has no bulk jetton endpoint, so TRON token reads
run only on the per-address path (five addresses or fewer, where one
`triggerconstantcontract` per token is bounded) and a TRON batch page keeps
native-only rows; the TON directory is native-only for the same reason, while
the key page reads its USDT through TonAPI. EVM and Solana carry their token
reads inside one JSON-RPC batch for the whole page, and no path fans a page out
to one HTTP request per address per token. Solana's `getTokenAccountsByOwner`
is an indexed method on both declared keyless RPCs (publicnode answers 400 and
asks for a personal token; the official host answers the browser with 403), so
the row marks those stablecoins unavailable instead of inventing zero — the
read is implemented and test-covered and works on a provider that serves the
method.

## D3. Display and money

- A non-zero amount renders next to the native balance as "12.50 USDT"; a zero
  amount stays off the row. A failed read is shown as an error title, never as
  "0".
- Stablecoins are priced the way the pages already price money: USDT uses the
  explicit $1.00 peg (the same rule as the wallet's asset table and
  `data/assets.json`), USDC uses the existing `USDCUSDT` ticker with the same
  6-hour TTL as every other symbol. If the ticker is stale or missing, the
  amount still renders but does not enter the USD total — a stale price is
  never applied. The USD total becomes native USD + priced stablecoin USD, and
  the "has balance" counter counts an address funded only in USDT.
- Formatting goes through `RotorAmount` (BigInt), no page-local formatters, per
  the SSOT rules.
