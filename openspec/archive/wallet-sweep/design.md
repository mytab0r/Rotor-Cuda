# Design: wallet sweep

## D1. Planning is pure arithmetic, in one module

`apps/site/wallet-sweep.js` (UMD, no DOM) turns a chain snapshot into an ordered
plan:

```
plan(chain, { native, nativeDecimals, tokens: [{symbol, address, decimals, amount}],
              fees: { nativeTransfer, tokenTransfer } })
  → { steps: [{kind: 'token'|'native', symbol, address?, amount}],
      tokenFees, nativeFee, nativeRemainder, refusals: [...] }
```

Rules:

- Token transfers come first, each moving its whole token balance.
- The fee pool for the token transfers is `tokenTransfer × N` with the existing
  20 % buffer used for EVM gas limits; the native step moves
  `native − tokenFees − nativeFee`.
- A plan is refused (with the reason, not a silent shrink) when the native
  balance cannot cover the token fees, when the native remainder is zero or
  below the chain's minimum send, or when a token amount is zero.
- `nativeRemainder` is what the destination actually receives as the native coin;
  the review shows it so the user sees the end state before signing.

## D2. Execution is sequential and honest

For each selected chain the page: reads the snapshot, plans, estimates each
transfer (`eth_estimateGas` with the existing 20 % rule on EVM; TRON energy via
`triggerconstantcontract` and the existing fee limit), builds and signs each
step locally, relays it through `/api/v1/relay/<chain>`, and waits for the
receipt (`eth_getTransactionReceipt`; TRON `gettransactioninfobyid`) with a
timeout. The next step in the chain does not start until the previous one is
confirmed, because a failed token transfer changes what the native step may
spend. A failure stops that chain with the provider's message; other selected
chains continue only after the user sees the result.

## D3. The relay route

`POST /api/v1/relay/<chain>` with `{ "raw": "0x…" }`:

- `chain` must be one of the chains the coordinator knows from the SSOT and the
  family must be one we send on (EVM, TRON); anything else is a named 400.
- Body cap 200 KB, the public per-IP rate limiter applies, the raw bytes are
  never logged and never echoed in errors.
- EVM: the raw transaction goes to the chain's `eth_sendRawTransaction` on the
  SSOT RPC; TRON: `wallet/broadcasthex` on TronGrid. The provider's answer is
  returned verbatim (a rejected transaction must be readable).
- The route signs nothing, stores nothing and has no key material anywhere.

## D4. Where the key comes from

The sweep operates on a **vault entry that is already unlocked**, or on a key
the user imports through the existing onboarding form first. There is no second
key input: one code path for decryption, one place where a secret is typed, and
the "key never leaves the tab" claim stays true. The page states this once,
above the destination field.

## D5. Selection and review

The sweep card lists the chains present in the vault entry with the planned
amount and fee per chain; mainnet chains require the same arm as a single send.
The review aggregates: per chain — tokens leaving, native leaving, fee, what
arrives; plus one total line for the destination. Confirm runs the plan; the
result table shows each transaction hash and status per chain.
