# Tasks: import one key for every supported network

## 1. Derivation and entries

- [ ] `deriveAll(parsed)` in `apps/site/wallet.js`: run the derivation core for
  the key's curve (and the ed25519 report for a raw 32-byte key), map rows to
  the wallet chain table by `address_id`, keep TON's `ton.address` step, and
  return `{ entries: [{chain, address, ...}], skipped: [...] }`.
- [ ] The all-networks import calls `addParsedEntry` per chain and reports
  `{added, skipped, failed}`; a duplicate per chain is skipped, a failed chain
  is named, and the rest still land.
- [ ] A single-chain import keeps the current path byte-for-byte.

## 2. Key tab

- [ ] The chain select gains `All supported networks` as the first option and
  the default; a specific chain keeps today's behavior.
- [ ] Summary line after the import ("Added 14 networks · 2 already in the
  vault · XRP not derivable from this key"), errors in the panel's existing
  error paragraph.
- [ ] Tests: a 64-hex key adds one entry per derivable chain; a second import
  of the same key skips every chain; a WIF with `all` derives the other chains;
  a chain with no row is reported, not silently dropped; no key material in any
  DOM attribute, URL or storage outside the encrypted vault.

## 3. Seed tab

- [ ] The same `All supported networks` default, deriving one entry per chain
  through the existing seed path; a single chain stays available.
- [ ] Tests mirroring §2 for a known test phrase.

## 4. Docs and gates

- [ ] `docs/site-map` note for `/cabinet/wallet`, `docs/changelog.md` line.
- [ ] Rendered check at 375/768/1280 (the select and the summary line), and
  `ui-audit --serve --routes cabinet/wallet` green; revert tier and a precise
  mutant; independent review by a second model.
