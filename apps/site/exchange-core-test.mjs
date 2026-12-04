// Exchange core and quote adapter tests.
//
// Usage: node apps/site/exchange-core-test.mjs
//
// No network and no DOM. The catalog comes from the generated SSOT, the
// adapters run against a fake fetch, and every amount stays a BigInt.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
require("./chains.generated.js");
require("./amount.js");
globalThis.RotorSwap = require("./wallet-swap.js");
require("./key-tools.js");
const core = require("./exchange-core.js");
const tron = require("./exchange-quote-tron.js");
const evm = require("./exchange-quote-evm.js");

let failed = 0;
function test(name, fn) {
  try {
    fn();
    console.log(`ok - ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`not ok - ${name}\n  ${err && err.stack ? err.stack : err}`);
  }
}
async function testAsync(name, fn) {
  try {
    await fn();
    console.log(`ok - ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`not ok - ${name}\n  ${err && err.stack ? err.stack : err}`);
  }
}

function u256(value) {
  return BigInt(value).toString(16).padStart(64, "0");
}

/* ABI uint256[] as getAmountsOut returns it: [offset = 32][length][values]. */
function amountsBlob(values, prefix = "0x") {
  return prefix + [u256(32), u256(values.length), ...values.map(u256)].join("");
}

function asset(id) {
  const found = core.findAsset(id);
  assert.ok(found, `asset ${id} is in the catalog`);
  return found;
}

const BNB = asset("bnb:BNB");
const BNB_USDT = asset("bnb:0x55d398326f99059fF775485246999027B3197955");
const BNB_USDC = asset("bnb:0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d");
const TRX = asset("tron:TRX");
const TRX_USDT = asset("tron:TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t");
const TRX_USDC = asset("tron:TEkxiTehnzSmSe2XqrBj4w32RUN966rdz8");
const ETH = asset("ethereum:ETH");
const USDC_ETH = asset("ethereum:0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48");

/* ---------------------------------------------------------------- catalog */

test("catalog carries native and token assets from the SSOT", () => {
  const assets = core.catalog();
  assert.ok(assets.length > 10, "catalog is not empty");
  assert.equal(assets.filter((entry) => entry.chain === "bnb").length, 4);
  assert.equal(assets.filter((entry) => entry.chain === "tron").length, 4);
  assert.equal(assets.filter((entry) => entry.testnet).length, 0, "testnets stay out");
  assert.equal(BNB.native, true);
  assert.equal(BNB.wrappedSymbol, "WBNB", "the wrapped symbol comes from swap.tokens");
  assert.equal(TRX.wrappedSymbol, "WTRX", "the wrapped symbol comes from swap.tokens");
  assert.equal(BNB_USDT.native, false);
  assert.equal(BNB_USDT.decimals, 18);
  assert.equal(TRX.decimals, 6);
  assert.equal(TRX_USDT.decimals, 6);
  assert.equal(ETH.routable, false, "Ethereum has no router in the SSOT yet");
});

/* ----------------------------------------------------------- pair legality */

test("a same-chain pair with a router is legal", () => {
  assert.deepEqual(core.checkPair(BNB, BNB_USDT), { legal: true, reason: "", crossChain: false });
  assert.deepEqual(core.checkPair(TRX, TRX_USDT), { legal: true, reason: "", crossChain: false });
  assert.deepEqual(core.checkPair(BNB_USDT, BNB_USDC), { legal: true, reason: "", crossChain: false });
});

test("the same asset is refused", () => {
  const pair = core.checkPair(BNB, BNB);
  assert.equal(pair.legal, false);
  assert.match(pair.reason, /same asset/i);
});

test("a cross-chain pair is legal for Symbiosis-supported chains", () => {
  // BNB and TRON are both in CROSS_CHAIN_ASSETS
  const pair = core.checkPair(BNB, TRX_USDT);
  assert.equal(pair.legal, true);
  assert.equal(pair.crossChain, true);
  assert.equal(pair.reason, "");
});

test("a chain without a router answers no route", () => {
  const pair = core.checkPair(ETH, USDC_ETH);
  assert.equal(pair.legal, false);
  assert.match(pair.reason, /no router/i);
});

test("native and wrapped are the same underlying asset", () => {
  const wrapped = asset("tron:TNUC9Qb1rRpS5CbWLmNMxXBjyFoydXjWFR");
  const pair = core.checkPair(TRX, wrapped);
  assert.equal(pair.legal, false);
  assert.match(pair.reason, /same asset/i);
});

/* ------------------------------------------------------------------- path */

test("the router path wraps the native asset through the SSOT contract", () => {
  assert.deepEqual(core.routePath(BNB, BNB_USDT), [BNB.wrapped, BNB_USDT.address]);
  assert.deepEqual(core.routePath(TRX, TRX_USDT), [TRX.wrapped, TRX_USDT.address]);
  assert.deepEqual(core.routePath(BNB_USDT, BNB), [BNB_USDT.address, BNB.wrapped]);
  assert.deepEqual(core.routePath(BNB_USDT, BNB_USDC),
    [BNB_USDT.address, BNB.wrapped, BNB_USDC.address]);
  // ETH is a valid cross-chain source (ethereum in CROSS_CHAIN_ASSETS) but has no wrapped token in SSOT
  // cross-chain path returns [from.wrapped, to.address].filter(Boolean) = [to.address] when from has no wrapped
  const crossChainPath = core.routePath(ETH, TRX_USDT);
  assert.ok(Array.isArray(crossChainPath));
  assert.equal(crossChainPath.length, 1);
  assert.equal(crossChainPath[0], TRX_USDT.address);
});

/* ------------------------------------------------------------- minimum */

test("minimumOut floors the expected amount with exact BigInt arithmetic", () => {
  assert.equal(core.minimumOut(1000n, 50), 995n);
  assert.equal(core.minimumOut(999n, 1), 998n);
  assert.equal(core.minimumOut(1n, 5000), 0n);
  assert.equal(core.minimumOut((10n ** 18n) + 1n, 1), 999900000000000000n);
  assert.equal(core.minimumOut("1000", 0), 1000n);
});

test("minimumOut refuses floats and out-of-range slippage", () => {
  assert.throws(() => core.minimumOut(1000, 50), /BigInt/i);
  assert.throws(() => core.minimumOut(1000n, 50.5), /integer/i);
  assert.throws(() => core.minimumOut(1000n, -1), /between 0 and 5000/i);
  assert.throws(() => core.minimumOut(1000n, 5001), /between 0 and 5000/i);
});

test("parseSlippage is basis points without a float round trip", () => {
  assert.equal(core.parseSlippage("0.5"), 50);
  assert.equal(core.parseSlippage("12.34"), 1234);
  assert.equal(core.parseSlippage("0"), 0);
  assert.throws(() => core.parseSlippage("0.555"), /precision/i);
  assert.throws(() => core.parseSlippage("50.01"), /between 0 and 50/i);
});

/* ------------------------------------------------------------------ quote */

const QUOTE_ARGS = {
  from: { asset: BNB, amount: 10n ** 18n },
  to: { asset: BNB_USDT },
  path: ["BNB", "WBNB", "USDT"],
  expected: 566040020154570853168n,
  slippageBps: 50,
  now: 1000,
  route: { kind: "same-chain", provider: "BNB Chain V2 router" },
  fees: { network: "paid in BNB when you sign", provider: "0", ours: "0" }
};

test("makeQuote builds the D1 object with atomic strings", () => {
  const quote = core.makeQuote(QUOTE_ARGS);
  assert.equal(quote.createdAt, 1000);
  assert.equal(quote.ttlMs, 60000);
  assert.equal(quote.from.amount, "1000000000000000000");
  assert.equal(quote.to.expected, "566040020154570853168");
  assert.equal(quote.to.minimum, "563209820053797998902");
  assert.deepEqual(quote.route.path, ["BNB", "WBNB", "USDT"]);
  assert.equal(quote.route.kind, "same-chain");
  assert.equal(quote.fees.ours, "0");
});

test("makeQuote refuses a zero expected amount", () => {
  assert.throws(() => core.makeQuote({ ...QUOTE_ARGS, expected: 0n }), /no output/i);
});

test("the quote expires exactly at the TTL boundary", () => {
  const quote = core.makeQuote(QUOTE_ARGS);
  assert.equal(core.quoteExpired(quote, 1000), false);
  assert.equal(core.quoteExpired(quote, 60999), false);
  assert.equal(core.quoteExpired(quote, 61000), true);
  assert.equal(core.remainingMs(quote, 60500), 500);
  assert.equal(core.remainingMs(quote, 70000), 0);
});

test("formatQuoteRows renders route, amounts, minimum, provider and fees", () => {
  const rows = core.formatQuoteRows(core.makeQuote(QUOTE_ARGS));
  const byId = Object.fromEntries(rows.map((row) => [row.id, row.value]));
  assert.equal(byId.route, "BNB → WBNB → USDT");
  assert.equal(byId.send, "1 BNB");
  assert.equal(byId.expected, "566.040020154570853168 USDT");
  assert.equal(byId.minimum, "563.209820053797998902 USDT");
  assert.equal(byId.provider, "BNB Chain V2 router");
  assert.match(byId.fees, /paid in BNB/);
  for (const row of rows) {
    assert.equal(typeof row.value, "string");
    assert.doesNotMatch(row.value, /e[+-]\d/i, `${row.id} uses scientific notation`);
  }
});

/* --------------------------------------------------------------- adapters */

const U256 = (value) => BigInt(value);

await testAsync("the EVM adapter sends selector 0xd06ca61f and parses the answer", async () => {
  const path = core.routePath(BNB, BNB_USDT);
  const calls = [];
  const fake = async (url, options) => {
    calls.push({ url, body: JSON.parse(options.body) });
    return {
      ok: true,
      status: 200,
      json: async () => ({
        jsonrpc: "2.0",
        id: 1,
        result: amountsBlob([10n ** 18n, 566040020154570853168n])
      })
    };
  };
  const result = await evm.quoteEvm({ chain: "bnb", amountIn: 10n ** 18n, path, fetchImpl: fake });
  assert.equal(result.expected, 566040020154570853168n);
  assert.equal(result.provider.id, "publicnode");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, globalThis.RotorProviders.find("bnb", "publicnode").url);
  assert.equal(calls[0].body.method, "eth_call");
  assert.equal(calls[0].body.params[0].to, BNB.router);
  const data = calls[0].body.params[0].data;
  assert.equal(data.slice(0, 10), "0xd06ca61f");
  assert.equal(data.slice(10, 74), u256(10n ** 18n));
  assert.equal(data.slice(74, 138), u256(64));
  assert.equal(data.slice(138, 202), u256(2));
  assert.equal(data.slice(202, 266), u256(U256("0x" + BNB.wrapped.slice(2))));
});

await testAsync("the EVM adapter reports a JSON-RPC error verbatim", async () => {
  const fake = async () => ({
    ok: true,
    status: 200,
    json: async () => ({ jsonrpc: "2.0", id: 1, error: { code: -32000, message: "execution reverted" } })
  });
  await assert.rejects(
    evm.quoteEvm({ chain: "bnb", amountIn: 10n ** 18n, path: core.routePath(BNB, BNB_USDT), fetchImpl: fake }),
    /execution reverted/
  );
});

await testAsync("the EVM adapter fails over to the next SSOT provider", async () => {
  const path = core.routePath(BNB, BNB_USDT);
  let attempt = 0;
  const fake = async () => {
    attempt += 1;
    if (attempt === 1) return { ok: false, status: 503 };
    return {
      ok: true,
      status: 200,
      json: async () => ({ jsonrpc: "2.0", id: 1, result: amountsBlob([1n, 2n]) })
    };
  };
  const result = await evm.quoteEvm({ chain: "bnb", amountIn: 1n, path, fetchImpl: fake });
  assert.equal(result.provider.id, "bsc-dataseed");
  assert.equal(result.expected, 2n);
});

await testAsync("the TRON adapter builds the constant call and parses the answer", async () => {
  const path = core.routePath(TRX, TRX_USDT);
  const calls = [];
  const fake = async (url, options) => {
    calls.push({ url, body: JSON.parse(options.body) });
    return {
      ok: true,
      status: 200,
      json: async () => ({
        result: { result: true },
        constant_result: [amountsBlob([100000000n, 28847387n], "").slice(0)]
      })
    };
  };
  const result = await tron.quoteTron({ chain: "tron", amountIn: 100000000n, path, fetchImpl: fake });
  assert.equal(result.expected, 28847387n);
  assert.equal(result.provider.id, "trongrid");
  assert.ok(calls[0].url.endsWith("/wallet/triggerconstantcontract"));
  assert.equal(calls[0].body.function_selector, "getAmountsOut(uint256,address[])");
  assert.equal(calls[0].body.visible, false);
  assert.equal(calls[0].body.owner_address, globalThis.RotorKeyTools.tronHexAddress(TRX.router));
  assert.equal(calls[0].body.contract_address, globalThis.RotorKeyTools.tronHexAddress(TRX.router));
  assert.equal(calls[0].body.parameter.length, 5 * 64);
  assert.equal(calls[0].body.parameter.slice(0, 64), u256(100000000n));
  assert.equal(calls[0].body.parameter.slice(64, 128), u256(64));
  assert.equal(calls[0].body.parameter.slice(128, 192), u256(2));
});

await testAsync("the TRON adapter surfaces a reverted constant call", async () => {
  const fake = async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      result: { result: false, message: Buffer.from("REVERT opcode executed").toString("hex") },
      constant_result: [""]
    })
  });
  await assert.rejects(
    tron.quoteTron({ chain: "tron", amountIn: 100000000n, path: core.routePath(TRX, TRX_USDT), fetchImpl: fake }),
    /reverted: REVERT opcode executed/
  );
});

/* ------------------------------------------------------------------- page */

test("the exchange page loads the modules in order and has the key field", () => {
  const html = readFileSync(new URL("./exchange.html", import.meta.url), "utf8");
  const order = [
    "/wallet-swap.js",
    "/key-tools.js",
    "/exchange-core.js",
    "/exchange-quote-tron.js",
    "/exchange-quote-evm.js",
    "/exchange-quote-symbiosis.js",
    "/exchange-exec-cross.js",
    "/wallet-evm.js",
    "/exchange.js"
  ];
  let last = -1;
  for (const assetPath of order) {
    const at = html.indexOf(assetPath);
    assert.ok(at > last, `${assetPath} must load in order`);
    last = at;
  }
  assert.match(html, /id="exchange-from"/);
  assert.match(html, /id="exchange-to"/);
  assert.match(html, /id="exchange-amount"/);
  assert.match(html, /id="exchange-slippage"/);
  assert.match(html, /id="exchange-countdown"/);
  assert.equal(core.DEFAULT_SLIPPAGE, "0.5");
  assert.doesNotMatch(html, /id="exchange-slippage"[^>]*value=/, "the default slippage lives in exchange-core.js");
  assert.match(html, /id="exchange-key"/, "signing page must have a key field");
  assert.match(html, /id="exchange-sign"/, "signing page must have a sign button");
  assert.equal((html.match(/<nav class="breadcrumbs"/g) || []).length, 1);
  assert.equal((html.match(/aria-current="page"/g) || []).length, 1);
});

test("the adapters carry no provider host literal", () => {
  for (const file of ["./exchange-quote-tron.js", "./exchange-quote-evm.js"]) {
    const source = readFileSync(new URL(file, import.meta.url), "utf8");
    assert.doesNotMatch(source, /https?:\/\//, `${file} must read URLs from the SSOT`);
  }
});

/* ------------------------------------------------------------ mutation guard */
test("cross-chain check: chain in list but family not in list still allows cross-chain", () => {
  // Mock asset with chain in CROSS_CHAIN_ASSETS but family NOT in it
  // This would fail if the mutation flips !== to === on the chain check
  const mockFrom = { ...BNB, chain: 'arbitrum', family: 'unknown-family-xyz', chainName: 'Arbitrum' };
  const mockTo = { ...TRX_USDT, chain: 'tron', family: 'tron', chainName: 'TRON' };
  const pair = core.checkPair(mockFrom, mockTo);
  assert.equal(pair.legal, true, "chain in list but family not should still be legal");
  assert.equal(pair.crossChain, true);
});

test("cross-chain check: family in list but chain not in list still allows cross-chain", () => {
  // Mock asset with family in CROSS_CHAIN_ASSETS but chain NOT in it
  const mockFrom = { ...BNB, chain: 'unknown-chain-xyz', family: 'evm', chainName: 'Unknown' };
  const mockTo = { ...TRX_USDT, chain: 'tron', family: 'tron', chainName: 'TRON' };
  const pair = core.checkPair(mockFrom, mockTo);
  assert.equal(pair.legal, true, "family in list but chain not should still be legal");
  assert.equal(pair.crossChain, true);
});

test("cross-chain check: neither chain nor family in list rejects cross-chain", () => {
  // Both chain and family NOT in CROSS_CHAIN_ASSETS
  const mockFrom = { ...BNB, chain: 'bitcoin', family: 'btc', chainName: 'Bitcoin' };
  const mockTo = { ...TRX_USDT, chain: 'tron', family: 'tron', chainName: 'TRON' };
  const pair = core.checkPair(mockFrom, mockTo);
  assert.equal(pair.legal, false, "neither in list should reject cross-chain");
  assert.match(pair.reason, /Cross-chain quotes are not available/);
});

if (failed) {
  console.error(`${failed} test(s) failed`);
  process.exit(1);
}
console.log("all exchange tests passed");