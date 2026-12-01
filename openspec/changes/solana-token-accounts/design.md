# Design: Solana stablecoin balances without a provider key

## D1. Derive the account, do not search for it

The Associated Token Account of `(owner, mint)` is
`findProgramAddress([owner, TOKEN_PROGRAM_ID, mint], ASSOCIATED_TOKEN_PROGRAM_ID)`.
The bump loop hashes `seeds || [bump] || program_id || "ProgramDerivedAddress"`
with sha256 and keeps the first hash that is **not** a valid ed25519 point;
`ed25519_dalek::VerifyingKey::from_bytes` performs exactly that check, so the
core needs no new curve code.

Ground-truth vectors (computed with `@solana/web3.js` and `@solana/spl-token`
2026-12-01, then read live through publicnode):

| owner | mint | ATA | live amount |
|---|---|---|---|
| 5tzFkiKscXHK5ZXCGbXZxdw7gTjjD1mBwuoFbhUvuAi9 | USDC | FzbcyEZ9m8xjtergWgWDq7mfPoHEbboBF791B6cTpzbq | 1 972 502.78 USDC |
| 5tzFkiKscXHK5ZXCGbXZxdw7gTjjD1mBwuoFbhUvuAi9 | USDT | CyBjGpte4Npi5zNkdtWumPxVW4kpMR8BuFSbA587xZES | (read) |
| 9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM | USDC | FGETo8T8wMcN2wCjav8VK6eh3dLk63evNDPxzLSJra8B | 1 169.60 USDC |
| 9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM | USDT | TB5FCqbNsnuLQgEjUuPaT9qtVPTT4U1A8rvi7qzEj2M | (read) |

Constants: `TOKEN_PROGRAM_ID = TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA`,
`ASSOCIATED_TOKEN_PROGRAM_ID = ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL`.

## D2. Read with an unindexed call

`getMultipleAccounts` takes at most 100 addresses per request. A key-page row
needs two accounts (USDT, USDC); a 60-row directory page needs 120, so it is
split into two requests. Each returned account must belong to the token program
and carry the expected mint at bytes 0..32, otherwise the entry is an error, not
a zero. The atomic amount is a little-endian u64 at bytes 64..72; decimals come
from the SSOT (both stablecoins are 6). A `null` account is a real zero balance.

The RPC order stays `data/providers.json` (official host first, publicnode as
the working fallback) — the official host refuses the browser with 403, which
is already the configured fallback case.

## D3. One path for the key page and the directories

The derivation runs in the WASM core (`solana_ata`), the batching and decoding
in `balance-providers.js`; `/key` and both directories consume the provider, so
no page carries its own copy. A JSON decoding failure, a wrong mint, a wrong
program owner and a request error each name the token as unavailable with the
reason in the title. The expected mint bytes are produced by the existing
`base58Decode` in `key-tools.js`, not by a second Base58 or crypto
implementation.
