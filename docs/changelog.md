# What's new for users

The human-readable changelog. `CHANGELOG.md` is the technical history generated
from commits; this page answers two questions: what can a visitor or wallet
user do now that they could not before, and what changed in the interface.
Every release adds a section here, filled from the `## For users` line of each
pull request (the PR template asks for it; "No user-visible change" is a valid
answer).

## Unreleased

### Wallet

- **Import one key for every supported network**: paste a WIF or a 64-hex key
  and the cabinet wallet derives and stores one entry per supported chain by
  default — Bitcoin, the EVM chains, TRON, Solana, Sui, TON, XRP, Litecoin,
  Dogecoin, Bitcoin Cash and Zcash — with one summary line (“Added N networks ·
  M already in the vault · X not derivable”). A single chain is still one click
  away. The seed-phrase tab gets the same all-networks default through the
  existing BIP44 presets. (ROT-601)
- **Sweep a wallet to one address** from the cabinet wallet: pick an unlocked
  key and one destination, tick the EVM mainnets or TRON mainnet to clear, and
  review the whole set before signing. The page reads the native and USDT/USDC
  balances, plans the fees up front (tokens first, native last), shows what
  leaves and what arrives on every network, then signs each step locally and
  waits for its receipt. A failed step stops that network and shows the
  provider’s answer verbatim; nothing is retried. (ROT-587)

### Site

- **Read-only exchange quotes** at `/exchange`: pick any two assets on one
  network and get the router quote with the route, expected and minimum
  received, fees, provider and a 60-second lock. TRON quotes SunSwap V2 and BNB
  Chain quotes its Uniswap V2-compatible router. No key field and no signing in
  this slice. (ROT-609)
- Every chain row on `/key/<hex>` and in the private-key and mnemonic
  directories now shows the address’s **USDT and USDC** balances on networks
  that have a stablecoin contract, not only the native coin. The amounts count
  toward the USD total; a provider that cannot answer marks that token
  unavailable instead of zero. (ROT-569)
- **USDT and USDC on Solana** now load without a provider key: the page derives
  the token account from the address locally and reads it through the public
  RPC, so the Solana rows no longer show those tokens as unavailable. (ROT-579)
- The key table names the network on every row — `Ethereum · USDC · USDT`
  instead of six EVM rows all reading `ETH` — and lists the stablecoins the row
  checks, so a zero balance no longer hides that the tokens were read. (ROT-589)

## 2.7.0 — 2026-11-25

### Wallet

- **Swap on TRON mainnet** from the cabinet wallet: pick TRX, USDT or USDC in
  and out, get a SunSwap V2 quote with the route, the expected and minimum
  amount at your slippage, then review and sign. A token-in swap asks you to
  approve the router first and says so on the review screen. (ROT-520)

## 2.6.0 — 2026-11-25

### Site

- The documentation page is split into sections with a table of contents, so a
  long page can be scanned instead of scrolled.
- The puzzle hub no longer carries the team console: `/run` owns token issuance,
  the CLI walkthrough and the job board, and the hub links there.

## 2.5.0 — 2026-11-25

### Site

- The landing page has one Contribute entry and the real tool cards (Milk Sad,
  seed phrase, vanity, brainwallet, security advisories) instead of a row of
  unrelated links.

## 2.4.0 — 2026-11-25

### Wallet

- Send **TRX and USDT (TRC-20) on TRON mainnet** from a key imported into the
  cabinet vault, with the same review screen and mainnet arm checkbox as EVM.
  The Nile testnet route stays available without arming. The key never leaves
  the browser; the page reads the latest block from TronGrid (publicnode as
  failover) and broadcasts once. (ROT-513)

### Site

- The landing "Puzzles" card no longer reserves empty space: the status line,
  the buttons and the caption now sit together instead of leaving a 66px gap.
  (ROT-533)

## 2.3.1 — 2026-11-24

No user-visible change. Board automation, the work-claim protocol and CI gate
fixes.

## 2.3.0 — 2026-11-24

No user-visible change. Board field hygiene and the product-split milestone.
