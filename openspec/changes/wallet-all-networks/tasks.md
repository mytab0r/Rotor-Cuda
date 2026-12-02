# Tasks: import one key for every supported network

## 1. Derivation and entries

- [x] `deriveAll(parsed)` in `apps/site/wallet.js`: runs the derivation core
  for the key's curve (and the ed25519 report for a raw 32-byte key), maps rows
  to the wallet chain table by `address_id`, keeps TON's `ton.address` step,
  and returns `{ entries, skipped }`.
- [x] The all-networks import calls `addParsedEntry` per chain and reports
  `{added, skipped, failed}`; a duplicate per chain is skipped, a failed chain
  is named, and the rest still land.
- [x] A single-chain import keeps the current path byte-for-byte.

## 2. Key tab

- [x] The chain select gains `All supported networks` as the first option and
  the default; a specific chain keeps today's behavior. The select returns to
  `all` after a lock/unlock cycle.
- [x] Summary line after the import (“Added N networks · M already in the
  vault · X not derivable”), errors in the panel's existing error paragraph.
- [x] Tests (`wallet-import-all-test.mjs`, 12): a 64-hex key maps one entry per
  derivable chain; a second import skips every chain; a WIF with `all` maps the
  other chains; a chain whose report failed is named and the rest still map;
  the summary counts added / already / not derivable; no key material in the
  DOM, URL or unencrypted storage.

## 3. Seed tab

- [x] The same `All supported networks` default, deriving one entry per chain
  through the existing seed path; a single chain stays available. The seed
  select is cloned from the key select's option list, so `all` is authored in
  one place.
- [x] Tests mirror §2 through the shared mapping helpers.

## 4. Docs and gates

- [x] `docs/site-map` note for `/cabinet/wallet`, `docs/changelog.md` line.
- [x] Rendered check at 375/768/1280 and
  `node scripts/ui-audit.mjs --serve --routes cabinet/wallet --viewports
  375,768,1280` → 6 runs, 0 violations. A real browser run on a fresh profile
  at 375: selector defaults to `All supported networks`, a hex key with the
  inline passphrase gives “Added 19 networks” and 19 entries, no overflow.
- [x] Revert tier: `node scripts/revert-fix.mjs --base origin/main
  --projects-area site` → `result: test proven`. Precise mutant on the per-chain
  duplicate rule (`!==` → `===`) fails `a duplicate is per chain`. Independent
  review by a second model.
