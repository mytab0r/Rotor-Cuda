// Tests for the all-network key/seed import contract:
//  - the pure mapping from the derive_report rows to every wallet chain,
//  - the per-chain duplicate rule and the secret form a chain stores,
//  - the one-line report (counts plus chains that are not derivable),
//  - the markup/runtime defaults that turn "all" on.
//
// The wasm derivation itself is covered by the key/send smoke tests; this
// file pins the pure planning rules so a chain can never be silently dropped.
//
// Usage: node apps/site/wallet-import-all-test.mjs

import fs from "node:fs";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const vault = require("./wallet-vault.js");

const html = fs.readFileSync(new URL("./wallet.html", import.meta.url), "utf8");
const script = fs.readFileSync(new URL("./wallet.js", import.meta.url), "utf8");

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function assertEqual(actual, expected, message) {
  if (actual !== expected) throw new Error(`${message}\n  expected: ${expected}\n  actual:   ${actual}`);
}

/* The wallet chain table, mirrored from wallet.js: a contract, not a second
 * runtime source. */
const CHAINS = [
  { slug: "bitcoin", label: "Bitcoin", curve: 0, addressId: "btc_p2wpkh" },
  { slug: "bitcoin-testnet", label: "Bitcoin testnet", curve: 0, addressId: "btc_p2wpkh", network: 1 },
  { slug: "ethereum", label: "Ethereum", curve: 0, addressId: "evm" },
  { slug: "bnb", label: "BNB Chain", curve: 0, addressId: "evm" },
  { slug: "arbitrum", label: "Arbitrum", curve: 0, addressId: "evm" },
  { slug: "optimism", label: "Optimism", curve: 0, addressId: "evm" },
  { slug: "base", label: "Base", curve: 0, addressId: "evm" },
  { slug: "polygon", label: "Polygon", curve: 0, addressId: "evm" },
  { slug: "avalanche", label: "Avalanche", curve: 0, addressId: "evm" },
  { slug: "zksync", label: "zkSync", curve: 0, addressId: "evm" },
  { slug: "litecoin", label: "Litecoin", curve: 0, addressId: "ltc_p2wpkh" },
  { slug: "bitcoin-cash", label: "Bitcoin Cash", curve: 0, addressId: "bch_legacy" },
  { slug: "dogecoin", label: "Dogecoin", curve: 0, addressId: "doge_p2pkh" },
  { slug: "zcash", label: "Zcash", curve: 0, addressId: "zcash_p2pkh" },
  { slug: "xrp", label: "XRP", curve: 0, addressId: "xrp_classic" },
  { slug: "tron", label: "TRON", curve: 0, addressId: "tron" },
  { slug: "solana", label: "Solana", curve: 1, addressId: "solana" },
  { slug: "sui", label: "Sui", curve: 1, addressId: "sui" },
  { slug: "ton", label: "TON", curve: 1, addressId: "ton" }
];

function row(id, address, label) {
  return { id, address, label: label || id };
}

function reports(overrides = {}) {
  const secp = {
    curve: "secp256k1",
    addresses: [
      row("btc_p2pkh_uncompressed", "1LegacyAddr"),
      row("btc_p2wpkh", "bc1qmain"),
      row("evm", "0x1111111111111111111111111111111111111111"),
      row("ltc_p2wpkh", "ltc1qmain"),
      row("bch_legacy", "1BchAddr"),
      row("doge_p2pkh", "DogeAddr"),
      row("zcash_p2pkh", "t1ZcashAddr"),
      row("xrp_classic", "rXrpAddr"),
      row("tron", "TXrpAddr")
    ]
  };
  const testnet = {
    curve: "secp256k1",
    addresses: [row("btc_p2wpkh", "tb1qtestnet")]
  };
  const ed = {
    curve: "ed25519",
    ed_pubkey: "ab".repeat(32),
    addresses: [
      row("solana", "SolanaAddr"),
      row("sui", "0x" + "22".repeat(32))
    ],
    ton_address: "EQTonAddr"
  };
  return Object.assign({ "0:0": secp, "0:1": testnet, "1:0": ed }, overrides);
}

const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

test("a 64-hex plan yields one entry for every wallet chain", () => {
  const plan = vault.mapDerivationToChains(CHAINS, reports());
  assertEqual(plan.entries.length, CHAINS.length, "one entry per chain");
  assertEqual(plan.skipped.length, 0, "nothing skipped when every report has a row");
  assertEqual(
    plan.entries.map((entry) => entry.chain).sort().join(","),
    CHAINS.map((chain) => chain.slug).sort().join(","),
    "the chain set matches the wallet table"
  );
  const byChain = Object.fromEntries(plan.entries.map((entry) => [entry.chain, entry]));
  assertEqual(byChain.bitcoin.address, "bc1qmain", "Bitcoin uses btc_p2wpkh");
  assertEqual(byChain["bitcoin-testnet"].address, "tb1qtestnet", "testnet uses the network report");
  assertEqual(byChain.ethereum.address, byChain.zksync.address, "EVM chains share the evm row");
  assertEqual(byChain.tron.address, "TXrpAddr", "TRON row");
  assertEqual(byChain.solana.address, "SolanaAddr", "ed25519 row");
  assertEqual(byChain.ton.address, "EQTonAddr", "TON comes from ton.address(ed_pubkey)");
});

test("a chain with no row in the report is named, not dropped", () => {
  const broken = reports();
  broken["0:0"] = {
    curve: "secp256k1",
    addresses: broken["0:0"].addresses.filter((entry) => entry.id !== "xrp_classic")
  };
  const plan = vault.mapDerivationToChains(CHAINS, broken);
  assert(!plan.entries.some((entry) => entry.chain === "xrp"), "XRP is not in the entries");
  const skipped = plan.skipped.find((entry) => entry.chain === "xrp");
  assert(skipped, "XRP is named in skipped");
  assert(/xrp_classic/.test(skipped.reason), `reason names the missing row: ${skipped.reason}`);
});

test("a chain whose report failed is named, and the rest still map", () => {
  const plan = vault.mapDerivationToChains(CHAINS, reports({ "0:1": { error: "bad key" } }));
  assertEqual(plan.entries.length, CHAINS.length - 1, "all mainnet entries survive");
  const skipped = plan.skipped.find((entry) => entry.chain === "bitcoin-testnet");
  assertEqual(skipped && skipped.reason, "bad key", "the report error is the reason");
});

test("TON is skipped with its reason when the TON step failed", () => {
  const broken = reports();
  broken["1:0"] = { curve: "ed25519", addresses: [], ton_error: "no TON library" };
  const plan = vault.mapDerivationToChains(CHAINS, broken);
  const skipped = plan.skipped.find((entry) => entry.chain === "ton");
  assertEqual(skipped && skipped.reason, "no TON library", "TON failure is reported");
  assert(!plan.entries.some((entry) => entry.chain === "ton"), "no guessed TON address");
});

test("a WIF's native chain keeps the address row its version byte chose", () => {
  const wif = {
    secret_type: "wif",
    chain: "bitcoin",
    addressId: "btc_p2pkh_uncompressed",
    secret: "5HueCGU8rMjxEXxiPuD5BDku4MkFqeZyd4dZ1jvhTVqvbTLvyTJ", // gitleaks:allow — fixed test vector, not a live key
    compressed: false,
    key: new Uint8Array(32).fill(1)
  };
  const plan = vault.mapDerivationToChains(CHAINS, reports(), {
    bitcoin: { addressId: wif.addressId, network: 0 }
  });
  const bitcoin = plan.entries.find((entry) => entry.chain === "bitcoin");
  assertEqual(bitcoin.address, "1LegacyAddr", "the uncompressed WIF keeps legacy P2PKH");
  assertEqual(bitcoin.addressId, "btc_p2pkh_uncompressed", "the address id is pinned");
  assertEqual(
    plan.entries.find((entry) => entry.chain === "ethereum").address,
    "0x1111111111111111111111111111111111111111",
    "the other chains come from the same scalar"
  );
});

test("the WIF is stored on its own chain, hex everywhere else", () => {
  const wif = {
    secret_type: "wif",
    chain: "dogecoin",
    secret: "6JZb9QzUcLh8p8s3v9dQhY6d3Hkn4E6kK1YhV7f8mE2rQ4sT5uV6w", // gitleaks:allow — fixed test vector, not a live key
    key: new Uint8Array(32).fill(0xab)
  };
  assertEqual(vault.importSecretForChain(wif, "dogecoin").secret_type, "wif", "native DOGE WIF");
  const other = vault.importSecretForChain(wif, "ethereum");
  assertEqual(other.secret_type, "hex", "other chains store hex");
  assertEqual(other.secret, "ab".repeat(32), "the scalar, not the WIF");
  const hex = { secret_type: "hex", secret: "00".repeat(31) + "01", key: new Uint8Array(32) };
  assertEqual(vault.importSecretForChain(hex, "bitcoin").secret_type, "hex", "hex stays hex");
});

test("a second import of the same key skips every chain", () => {
  const plan = vault.mapDerivationToChains(CHAINS, reports());
  const source = { secret_type: "hex", secret: "00".repeat(31) + "01", key: new Uint8Array(32) };
  const entries = [];
  const derived = {};
  plan.entries.forEach((entry, index) => {
    const id = `entry-${index}`;
    const secret = vault.importSecretForChain(source, entry.chain);
    entries.push({ id, chain: entry.chain, secret_type: secret.secret_type, secret: secret.secret });
    derived[id] = { address: entry.address };
  });
  for (const entry of plan.entries) {
    const secret = vault.importSecretForChain(source, entry.chain);
    assert(
      vault.isDuplicateImport(
        { chain: entry.chain, secret: secret.secret, address: entry.address },
        entries,
        derived
      ),
      `${entry.chain} must be a duplicate`
    );
  }
});

test("a duplicate is per chain: the same key on a new chain is admitted", () => {
  const entries = [{ id: "a", chain: "ethereum", secret: "00".repeat(31) + "01" }];
  assert(
    vault.isDuplicateImport({ chain: "ethereum", secret: "00".repeat(31) + "01" }, entries, {}),
    "same chain + same secret"
  );
  assert(
    !vault.isDuplicateImport({ chain: "polygon", secret: "00".repeat(31) + "01" }, entries, {}),
    "another chain is not a duplicate"
  );
  assert(
    vault.isDuplicateImport({ chain: "ethereum", secret: "ff".repeat(32) }, entries, {
      a: { address: "0xabc" }
    }) === false,
    "a different secret and address is new"
  );
  assert(
    vault.isDuplicateImport({ chain: "ethereum", secret: "ff".repeat(32), address: "0xabc" }, entries, {
      a: { address: "0xabc" }
    }),
    "the same cached address on the chain is a duplicate"
  );
});

test("the summary reports added, already-in-vault and not-derivable", () => {
  assertEqual(
    vault.formatImportSummary({ added: 14, skipped: 2, failed: [{ chain: "xrp", label: "XRP" }] }),
    "Added 14 networks · 2 already in the vault · XRP not derivable from this key",
    "full summary"
  );
  assertEqual(
    vault.formatImportSummary({ added: 1, skipped: [], failed: [] }),
    "Added 1 network",
    "singular"
  );
  assertEqual(
    vault.formatImportSummary({
      added: 4,
      skipped: 0,
      failed: [{ chain: "solana", label: "Solana" }, { chain: "ton", label: "TON" }]
    }),
    "Added 4 networks · Solana, TON not derivable from this key",
    "several failures"
  );
  assertEqual(vault.formatImportSummary({}), "Added 0 networks", "empty report");
});

test("the summary never carries key material", () => {
  const text = vault.formatImportSummary({
    added: 3,
    skipped: 1,
    failed: [{ chain: "xrp", label: "XRP" }]
  });
  assert(!/\b[0-9a-f]{64}\b/i.test(text), "no 64-hex key");
  assert(!/\b(?:5[HJK][1-9A-HJ-NP-Za-km-z]{49}|[KL][1-9A-HJ-NP-Za-km-z]{51})\b/.test(text), "no WIF");
});

/* ---------------------------------------------------------- UI contract */

test("both onboarding selects default to All supported networks", () => {
  assert(/<option value="all" selected>All supported networks<\/option>/.test(html), "the all option is first and selected");
  assertEqual(html.match(/<option value="all"/g).length, 1, "the option is authored once; the seed select clones it");
  assert(/id="wallet-add-summary"[^>]*role="status"/.test(html), "the key tab has a summary line");
  assert(/id="wallet-seed-summary"[^>]*role="status"/.test(html), "the seed tab has a summary line");
  assert(!/Select a chain/.test(html), "the empty placeholder is gone");
});

test("wallet.js resets to all, maps the report and reports the counts", () => {
  assert(/async function deriveAll\(/.test(script), "deriveAll exists");
  assert(/vault\.mapDerivationToChains\(CHAINS, reports, overrides\)/.test(script), "the chain table is mapped");
  assert(/vault\.isDuplicateImport\(/.test(script), "the shared duplicate rule is used");
  assert(/vault\.formatImportSummary\(report\)/.test(script), "the summary is formatted in one place");
  assert(/importChain\.value = 'all'/.test(script), "the key tab resets to all after import");
  assert(/seedChain\.value = 'all'/.test(script), "the seed tab defaults to all");
  assert(
    /function clearInputs\(\)[\s\S]{0,220}importChain\.value = 'all'[\s\S]{0,120}seedChain\.value = 'all'/.test(script),
    "lock/unlock clears both selects back to all, not to an empty choice"
  );
  assert(/async function addSeedAll\(/.test(script), "the seed tab has the all path");
  assert(!/localStorage[^\n]*parsed\.secret/.test(script), "no parsed secret goes to localStorage");
  assert(!/pushState[^\n]*parsed\.secret/.test(script), "no parsed secret goes to the URL");
});

let failed = 0;
for (const { name, fn } of tests) {
  try {
    await fn();
    console.log(`ok - ${name}`);
  } catch (error) {
    failed += 1;
    console.error(`not ok - ${name}`);
    console.error(`  ${error && error.message ? error.message : error}`);
  }
}
if (failed) {
  console.error(`\n${failed} of ${tests.length} import-all tests failed`);
  process.exit(1);
}
console.log(`\nall ${tests.length} import-all tests passed`);
