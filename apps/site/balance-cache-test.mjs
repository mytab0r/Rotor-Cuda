#!/usr/bin/env node
/* Tests for the pure balance-cache codec. No browser, no network. */
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const cache = require("./balance-cache.js");
// amount.js attaches `RotorAmount` to globalThis; appendTokenSpans formats
// through it, exactly as the pages do.
require("./amount.js");

let failed = 0;
function test(name, fn) {
  try {
    const result = fn();
    if (result && typeof result.then === "function") {
      return result.then(
        () => console.log(`ok - ${name}`),
        (err) => { failed += 1; console.error(`not ok - ${name}\n  ${err && err.stack ? err.stack : err}`); },
      );
    }
    console.log(`ok - ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`not ok - ${name}\n  ${err && err.stack ? err.stack : err}`);
  }
  return Promise.resolve();
}

const NOW = 1700000000000;

/* Minimal DOM and line stubs: appendTokenSpans only needs createElement and
 * appendChild, so the real browser renderer can be exercised under Node. */
function tokenLine() {
  return {
    children: [],
    appendChild(child) {
      this.children.push(child);
      return child;
    },
  };
}

function withDocumentStub(fn) {
  const previous = globalThis.document;
  globalThis.document = {
    createElement(tagName) {
      return {
        tagName,
        className: "",
        textContent: "",
        title: "",
        children: [],
        appendChild(child) {
          this.children.push(child);
          return child;
        },
      };
    },
  };
  try {
    return fn();
  } finally {
    if (previous === undefined) delete globalThis.document;
    else globalThis.document = previous;
  }
}

const tests = [
  test("cache key includes provider, chain and address", () => {
    assert.equal(cache.cacheKey("mempool", "bitcoin", "bc1q"), "mempool|bitcoin|bc1q");
  }),

  test("TTL is 60s for BTC and 30s for EVM, 60s for others", () => {
    assert.equal(cache.ttlFor("mempool"), 60000);
    assert.equal(cache.ttlFor("blockchain.info"), 60000);
    assert.equal(cache.ttlFor("evm"), 30000);
    assert.equal(cache.ttlFor("tronscan"), 60000);
    assert.equal(cache.ttlFor("solana"), 60000);
  }),

  test("fresh cache hit inside TTL", () => {
    const entry = cache.makeEntry({ balance: "42" }, "test", NOW - 5000);
    assert.equal(cache.isSuccess(entry), true);
    assert.equal(cache.isFresh(entry, 60000, NOW), true);
    assert.equal(cache.shouldRefresh(entry, 60000, NOW), false);
  }),

  test("cache miss and stale entry both need refresh", () => {
    assert.equal(cache.shouldRefresh(null, 60000, NOW), true);
    const stale = cache.makeEntry({ balance: "1" }, "test", NOW - 61000);
    assert.equal(cache.isStale(stale, 60000, NOW), true);
    assert.equal(cache.shouldRefresh(stale, 60000, NOW), true);
    const fresh = cache.makeEntry({ balance: "1" }, "test", NOW - 1000);
    assert.equal(cache.shouldRefresh(fresh, 60000, NOW), false);
  }),

  test("provider error is never a success and never replaces a good value", () => {
    const error = cache.makeErrorEntry("HTTP 429", "test", NOW);
    assert.equal(cache.isSuccess(error), false);
    assert.equal(cache.shouldRefresh(error, 60000, NOW), true);

    const good = cache.makeEntry({ balance: "7" }, "test", NOW - 30000);
    const merged = cache.mergeEntries(good, error);
    assert.equal(merged.value.balance, "7");
    assert.equal(merged.error, undefined);

    const onlyError = cache.mergeEntries(null, error);
    assert.equal(onlyError.error, "HTTP 429");
    assert.equal(cache.isSuccess(onlyError), false);
  }),

  test("refresh selects only failed or stale records", () => {
    const records = [
      { key: "fresh", entry: cache.makeEntry({ balance: "1" }, "p", NOW - 1000) },
      { key: "stale", entry: cache.makeEntry({ balance: "2" }, "p", NOW - 90000) },
      { key: "failed", entry: cache.makeErrorEntry("HTTP 500", "p", NOW - 10) },
      { key: "missing", entry: null },
    ];
    assert.deepEqual(cache.selectStale(records, 60000, NOW), ["stale", "failed", "missing"]);
  }),

  test("age labels are human and empty without an entry", () => {
    assert.equal(cache.ageLabel(null, NOW), "");
    assert.equal(cache.ageLabel(cache.makeEntry(1, "p", NOW - 500), NOW), "just now");
    assert.equal(cache.ageLabel(cache.makeEntry(1, "p", NOW - 12000), NOW), "12s ago");
    assert.equal(cache.ageLabel(cache.makeEntry(1, "p", NOW - 120000), NOW), "2m ago");
  }),

  test("relative time labels absolute timestamps for the TRON last-tx cell", () => {
    assert.equal(cache.relativeTime(NOW - 500, NOW), "just now");
    assert.equal(cache.relativeTime(NOW - 120000, NOW), "2m ago");
    assert.equal(cache.relativeTime(NOW - 7200000, NOW), "2h ago");
    assert.equal(cache.relativeTime(NOW - 3 * 86400000, NOW), "3d ago");
    assert.equal(cache.relativeTime(NOW + 1000, NOW), "");
    assert.equal(cache.relativeTime("not-a-number", NOW), "");
  }),

  test("limiter keeps concurrency bounded", async () => {
    const limit = 5;
    const run = cache.createLimiter(limit);
    let active = 0;
    let maxActive = 0;
    await Promise.all(Array.from({ length: 20 }, () => run(async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 5));
      active -= 1;
    })));
    assert.equal(maxActive, limit);
    assert.equal(active, 0);
  }),

  test("backoff grows exponentially with deterministic jitter", () => {
    const fixed = { random: () => 0.5, jitter: 0, baseDelay: 400, factor: 2, maxDelay: 8000 };
    assert.equal(cache.backoffDelay(0, fixed), 400);
    assert.equal(cache.backoffDelay(1, fixed), 800);
    assert.equal(cache.backoffDelay(2, fixed), 1600);
    const jittered = cache.backoffDelay(1, { random: () => 1, jitter: 0.5, baseDelay: 400, factor: 2 });
    assert.equal(jittered, 1200);
  }),

  test("withRetry retries a 500 once and then stops", async () => {
    let calls = 0;
    const err = new Error("HTTP 500");
    err.status = 500;
    await assert.rejects(
      cache.withRetry(async () => { calls += 1; throw err; }, { attempts: 2, baseDelay: 1, random: () => 0.5 }),
      /HTTP 500/,
    );
    assert.equal(calls, 2);
  }),

  test("withRetry does not retry a 400", async () => {
    let calls = 0;
    const err = new Error("HTTP 404");
    err.status = 404;
    await assert.rejects(cache.withRetry(async () => { calls += 1; throw err; }, { baseDelay: 1 }), /HTTP 404/);
    assert.equal(calls, 1);
  }),

  test("withRetry succeeds on the second transient attempt", async () => {
    let calls = 0;
    const result = await cache.withRetry(async () => {
      calls += 1;
      if (calls === 1) {
        const err = new Error("network");
        throw err;
      }
      return "ok";
    }, { baseDelay: 1, random: () => 0.5 });
    assert.equal(result, "ok");
    assert.equal(calls, 2);
  }),

  test("empty address is not a valid request target", () => {
    assert.equal(cache.hasAddress(""), false);
    assert.equal(cache.hasAddress("   "), false);
    assert.equal(cache.hasAddress("bc1qexample"), true);
  }),

  test("haskoin batch maps 60 rows by index and sums confirmed + unconfirmed", () => {
    const addresses = Array.from({ length: 60 }, (_, i) => `legacy${i}`);
    // The provider echoes CashAddr, not the legacy address that was sent.
    const rows = addresses.map((_, i) => ({
      address: `bitcoincash:qqq${i}`,
      confirmed: String(1000 + i),
      unconfirmed: i % 2 ? "-1" : "0",
      txs: i,
    }));
    const parsed = cache.parseHaskoinBchBatch(rows, addresses);
    assert.equal(parsed.length, 60);
    assert.deepEqual(parsed[0], { amount: "1000", tx: 0 });
    assert.deepEqual(parsed[1], { amount: "1000", tx: 1 });
    assert.deepEqual(parsed[59], { amount: "1058", tx: 59 });

    assert.deepEqual(cache.parseHaskoinBchBatch([{ confirmed: "42" }], ["a"]), [{ amount: "42", tx: null }]);
    assert.deepEqual(cache.parseHaskoinBchBatch([{}], ["a"]), [null], "a malformed row is null");
    assert.equal(cache.parseHaskoinBchBatch([{ confirmed: "1" }], ["a", "b"]), null, "length mismatch");
    assert.equal(cache.parseHaskoinBchBatch({ confirmed: "1" }, ["a"]), null, "non-array body");
    assert.equal(cache.parseHaskoinBchBatch([{ confirmed: "1" }], undefined), null, "missing request list");
    assert.deepEqual(
      cache.parseHaskoinBchBatch([{ confirmed: "1", unconfirmed: "-5" }], ["a"]),
      [{ amount: "0", tx: null }],
      "a negative net balance clamps to zero instead of going negative"
    );
  }),

  test("blockcypher doge batch maps rows by index and keeps the probe values", () => {
    const addresses = Array.from({ length: 60 }, (_, i) => `doge${i}`);
    // The echoed address is ignored; the row position is the key.
    const rows = addresses.map((_, i) => ({
      address: `D-echo-${59 - i}`,
      balance: String(1000 + i),
      total_received: String(5000 + i),
      n_tx: i,
    }));
    const parsed = cache.parseBlockcypherDogeBatch(addresses, rows);
    assert.equal(parsed.length, 60);
    assert.deepEqual(parsed[0], { amount: "1000", received: "5000", tx: 0 });
    assert.deepEqual(parsed[1], { amount: "1001", received: "5001", tx: 1 });
    assert.deepEqual(parsed[59], { amount: "1059", received: "5059", tx: 59 });

    // Single-address probe (live 2026-11-22): BlockCypher answers a bare object.
    const probeAddress = "DH5yaieqoZN36fDVciNyRueRGvGLR3mr7L";
    const probe = cache.parseBlockcypherDogeBatch([probeAddress], {
      address: probeAddress,
      balance: "6223536467666",
      total_received: "4385334473843834264",
      n_tx: 1487,
    });
    assert.deepEqual(probe, [{
      amount: "6223536467666",
      received: "4385334473843834264",
      tx: 1487,
    }], "the single-object form is wrapped into a one-row array");

    assert.deepEqual(
      cache.parseBlockcypherDogeBatch(["a"], [{}]),
      [{ amount: "0", received: "0", tx: 0 }],
      "missing fields are zero, never NaN"
    );
    assert.deepEqual(
      cache.parseBlockcypherDogeBatch(["a"], [{ balance: "-5", total_received: "-7", n_tx: 0 }]),
      [{ amount: "0", received: "0", tx: 0 }],
      "a negative total clamps to zero instead of going negative"
    );
    assert.deepEqual(cache.parseBlockcypherDogeBatch(["a"], [null]), [null], "a malformed row is null");
    assert.equal(cache.parseBlockcypherDogeBatch(["a", "b"], [{ balance: "1" }]), null, "length mismatch");
    assert.equal(cache.parseBlockcypherDogeBatch(["a", "b"], { balance: "1" }), null, "an object for two addresses is rejected");
    assert.equal(cache.parseBlockcypherDogeBatch(undefined, [{ balance: "1" }]), null, "missing request list");
  }),

  test("free-provider bodies decode to atomic amounts", () => {
    // XRPScan: drops in account_data.Balance, transaction count alongside.
    assert.deepEqual(
      cache.parseXrpAccount({ account_data: { Balance: "12345678", TransactionCount: 7 } }),
      { amount: "12345678", tx: 7 },
    );
    assert.equal(cache.parseXrpAccount({ balance_drops: "42" }).amount, "42");
    assert.equal(cache.parseXrpAccount({}), null);

    // Solana getBalance / getMultipleAccounts.
    assert.equal(
      cache.parseSolanaBalance({ result: { context: { slot: 1 }, value: 2039280 } }).amount,
      "2039280",
    );
    assert.deepEqual(
      cache.parseSolanaAccounts({ result: { value: [{ lamports: 5 }, null, {}] } }),
      ["5", "0", "0"],
    );
    assert.equal(cache.parseSolanaAccounts({ result: {} }), null);

    // Sui: GraphQL (live public shape) and the legacy JSON-RPC result.
    assert.equal(
      cache.parseSuiBalance({
        data: { address: { balance: { totalBalance: "1000000000" } } },
      }).amount,
      "1000000000",
    );
    assert.equal(
      cache.parseSuiBalance({ result: { coinType: "0x2::sui::SUI", totalBalance: "42" } })
        .amount,
      "42",
    );
    assert.equal(cache.parseSuiBalance({ data: { address: { balance: {} } } }), null);

    // TON Center: nanotons string, and an explicit failure body.
    assert.equal(cache.parseTonBalance({ ok: true, result: "250000000" }).amount, "250000000");
    assert.equal(cache.parseTonBalance({ ok: false, error: "invalid address" }), null);

    // BlockCypher balance: atomic units, final_* preferred over the raw fields.
    assert.deepEqual(
      cache.parseBlockcypherBalance({
        balance: 150000,
        final_balance: 175000,
        total_received: 900000,
        n_tx: 4,
        final_n_tx: 5,
      }),
      { amount: "175000", received: "900000", txs: 5 },
    );
    assert.deepEqual(cache.parseBlockcypherBalance({ balance: 42 }), {
      amount: "42",
      received: null,
      txs: null,
    });
    assert.equal(cache.parseBlockcypherBalance({ total_received: 10 }), null);

    // Haskoin BCH: one entry per address, satoshis split into confirmed and
    // (possibly negative) unconfirmed, plus the tx count.
    assert.deepEqual(
      cache.parseHaskoinBch([{ confirmed: 5593777459, unconfirmed: -500, txs: 11724 }]),
      { confirmed: "5593777459", unconfirmed: "-500", txs: 11724 },
    );
    assert.deepEqual(cache.parseHaskoinBch([{ confirmed: "42" }]), {
      confirmed: "42",
      unconfirmed: "0",
      txs: null,
    });
    assert.equal(cache.parseHaskoinBch([]), null);
    assert.equal(cache.parseHaskoinBch({ confirmed: 1 }), null);
    assert.equal(cache.parseHaskoinBch([{ txs: 3 }]), null);

    // Numeric shapes stay strings; negative/float values are not amounts.
    assert.equal(cache.atomicAmount(123), "123");
    assert.equal(cache.atomicAmount(-1), null);
    assert.equal(cache.atomicAmount(1.5), null);
  }),

  test("Esplora address body decodes to a confirmed satoshi balance", () => {
    // Pinned live probe (2026-11-22, the SSOT litecoinspace endpoint): funded
    // minus spent is 70827261 sat for this address.
    assert.deepEqual(
      cache.parseLitecoinSpaceAddress({
        address: "LdP8Qox1VAhCzLJNqrr74YovaWYyNBUWvL",
        chain_stats: {
          funded_txo_count: 4724,
          funded_txo_sum: 468500180181831,
          spent_txo_count: 4687,
          spent_txo_sum: 468500109354570,
          tx_count: 9462,
        },
        mempool_stats: {
          funded_txo_count: 0,
          funded_txo_sum: 0,
          spent_txo_count: 0,
          spent_txo_sum: 0,
          tx_count: 0,
        },
      }),
      { amount: "70827261" },
    );
    assert.deepEqual(
      cache.parseLitecoinSpaceAddress({ chain_stats: { funded_txo_sum: "10", spent_txo_sum: "4" } }),
      { amount: "6" },
      "string sums are accepted",
    );
    assert.deepEqual(
      cache.parseLitecoinSpaceAddress({ chain_stats: { funded_txo_sum: 4, spent_txo_sum: 10 } }),
      { amount: "0" },
      "a negative net clamps to zero",
    );

    // Malformed bodies are rejected, never reported as a zero balance.
    assert.equal(cache.parseLitecoinSpaceAddress(null), null);
    assert.equal(cache.parseLitecoinSpaceAddress([]), null);
    assert.equal(cache.parseLitecoinSpaceAddress({}), null);
    assert.equal(cache.parseLitecoinSpaceAddress({ chain_stats: [] }), null);
    assert.equal(
      cache.parseLitecoinSpaceAddress({ chain_stats: { funded_txo_sum: "lots", spent_txo_sum: 0 } }),
      null,
    );
    assert.equal(cache.parseLitecoinSpaceAddress({ chain_stats: { funded_txo_sum: 1 } }), null);
    assert.equal(
      cache.parseLitecoinSpaceAddress({ chain_stats: { funded_txo_sum: 1.5, spent_txo_sum: 0 } }),
      null,
    );
  }),

  test("SoChain decimal coin strings convert to atomic units without floats", () => {
    // Valid: 8-decimal coin strings become satoshis as BigInt.
    assert.deepEqual(
      cache.parseSochainBalance({
        status: "success",
        data: { confirmed: "0.14201511", unconfirmed: "0.00000000" },
      }),
      { confirmed: 14201511n, unconfirmed: 0n },
    );
    assert.deepEqual(
      cache.parseSochainBalance({
        status: "success",
        data: { confirmed: "1234.5", unconfirmed: "0.25" },
      }),
      { confirmed: 123450000000n, unconfirmed: 25000000n },
    );

    // Zero is a real zero, not a missing balance.
    assert.deepEqual(
      cache.parseSochainBalance({
        status: "success",
        data: { confirmed: "0", unconfirmed: "0.00000000" },
      }),
      { confirmed: 0n, unconfirmed: 0n },
    );

    // Rounding: the fractional part truncates to 8 digits (no Number math).
    assert.equal(
      cache.parseSochainBalance({
        status: "success",
        data: { confirmed: "0.123456789", unconfirmed: "0" },
      }).confirmed,
      12345678n,
    );
    assert.equal(
      cache.parseSochainBalance({
        status: "success",
        data: { confirmed: "0.000000001", unconfirmed: "0" },
      }).confirmed,
      0n,
    );

    // Malformed bodies return null; the caller (parseProviderJson) throws, so a
    // provider error can never be cached as a zero balance.
    assert.equal(cache.parseSochainBalance({ status: "fail", data: {} }), null);
    assert.equal(cache.parseSochainBalance(null), null);
    assert.equal(cache.parseSochainBalance({ status: "success", data: [] }), null);
    assert.equal(
      cache.parseSochainBalance({ status: "success", data: { confirmed: "lots", unconfirmed: "0" } }),
      null,
    );
    assert.equal(
      cache.parseSochainBalance({ status: "success", data: { confirmed: "-1", unconfirmed: "0" } }),
      null,
    );
  }),

  test("balanceOf calldata is the selector plus the 20-byte address, left-padded", () => {
    assert.equal(
      cache.evmBalanceOfData("0x7E5F4552091A69125d5DfCb7b8C2659029395Bdf"),
      "0x70a08231" + "0".repeat(24) + "7e5f4552091a69125d5dfcb7b8c2659029395bdf",
    );
    assert.throws(() => cache.evmBalanceOfData("0x1234"), /20 bytes/);
  }),

  test("a 32-byte uint256 decodes exactly, a zero word is zero, junk is null", () => {
    assert.equal(cache.parseUint256("0x" + "0".repeat(56) + "75bcd15"), "123456789");
    assert.equal(cache.parseUint256("0x" + "0".repeat(64)), "0");
    assert.equal(
      cache.parseUint256("0x" + "f".repeat(64)),
      "115792089237316195423570985008687907853269984665640564039457584007913129639935",
    );
    assert.equal(cache.parseUint256("0x" + "f".repeat(65)), null);
    assert.equal(cache.parseUint256("0xzz"), null);
    assert.equal(cache.parseUint256(null), null);
  }),

  test("Solana token accounts decode to raw and display amounts", () => {
    const body = {
      result: {
        value: [
          { account: { data: { parsed: { info: { tokenAmount: { amount: "1250000", uiAmountString: "1.25" } } } } } },
          { account: { data: { parsed: { info: { tokenAmount: { amount: "0", uiAmountString: "0" } } } } } },
        ],
      },
    };
    assert.deepEqual(cache.parseSolanaTokenAccounts(body), [
      { amount: "1250000", uiAmountString: "1.25" },
      { amount: "0", uiAmountString: "0" },
    ]);
    assert.equal(cache.parseSolanaTokenAccounts({ result: { value: "no" } }), null);
    assert.equal(cache.parseSolanaTokenAccounts(null), null);
  }),

  test("TRON constant and TonAPI jetton bodies decode to raw units", () => {
    assert.equal(
      cache.parseTronConstant({ constant_result: ["0x" + "0".repeat(56) + "4c4b40"] }),
      "5000000",
    );
    assert.equal(cache.parseTronConstant({ constant_result: [] }), null);
    assert.equal(cache.parseTronConstant({ error: "x" }), null);
    assert.equal(cache.parseTonJettonBalance({ balance: "10000000" }), "10000000");
    assert.equal(cache.parseTonJettonBalance({ balance: "lots" }), null);
    assert.equal(cache.parseTonJettonBalance({ balance: "1", error: "x" }), null);
  }),

  test("positiveTokens keeps only non-zero stablecoin entries", () => {
    const value = {
      tokens: [
        { symbol: "USDT", amount: "10000000", decimals: 6 },
        { symbol: "USDC", amount: "0", decimals: 6 },
        { symbol: "DAI", amount: "bad", decimals: 6 },
        { symbol: "TUSD", error: "unavailable", decimals: 6 },
      ],
    };
    assert.deepEqual(cache.positiveTokens(value).map((token) => token.symbol), ["USDT"]);
    assert.deepEqual(cache.positiveTokens({}), []);
  }),

  test("appendTokenSpans prints a funded stablecoin as one span", () => {
    withDocumentStub(() => {
      const line = tokenLine();
      cache.appendTokenSpans(line, {
        tokens: [{ symbol: "USDT", amount: "12500000", decimals: 6 }],
      });
      assert.equal(line.children.length, 1);
      assert.equal(line.children[0].className, "bal token has-balance");
      assert.equal(line.children[0].textContent, "12.5 USDT");
    });
  }),

  test("appendTokenSpans prints nothing for a zero amount", () => {
    withDocumentStub(() => {
      const line = tokenLine();
      cache.appendTokenSpans(line, {
        tokens: [
          { symbol: "USDC", amount: "0", decimals: 6 },
          { symbol: "USDT", amount: null, decimals: 6 },
        ],
      });
      assert.equal(line.children.length, 0);
    });
  }),

  test("appendTokenSpans names a failed token read", () => {
    withDocumentStub(() => {
      const line = tokenLine();
      cache.appendTokenSpans(line, {
        tokens: [{ symbol: "DAI", error: "unexpected response", decimals: 18 }],
      });
      assert.equal(line.children.length, 1);
      assert.equal(line.children[0].className, "token err");
      assert.equal(line.children[0].textContent, "DAI unavailable");
      assert.equal(line.children[0].title, "unexpected response");
    });
  }),

  test("appendTokenSpans tolerates null and malformed token amounts", () => {
    withDocumentStub(() => {
      const line = tokenLine();
      cache.appendTokenSpans(line, {
        tokens: [null, { symbol: "USDT", amount: "junk", decimals: 6 }],
      });
      assert.equal(line.children.length, 0);
    });
  }),
];

await Promise.all(tests);
if (failed) {
  console.error(`${failed} balance-cache test(s) failed`);
  process.exit(1);
}
console.log("balance-cache: all tests passed");
