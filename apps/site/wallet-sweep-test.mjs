// Wallet sweep planner tests (apps/site/wallet-sweep.js).
//
// Usage: node apps/site/wallet-sweep-test.mjs
//
// No network and no DOM: the module under test is pure BigInt arithmetic. The
// cases mirror tasks.md section 1: one token, two tokens, native only, a native
// balance that cannot cover two token fees, a zero remainder, a token with no
// SSOT contract, the tokens-before-native ordering, and the 20% fee buffer.

import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

// amount.js installs the shared RotorAmount on globalThis, exactly as the
// served page loads it before the wallet scripts.
require("./amount.js");
const sweep = require("./wallet-sweep.js");

const USDT = "0xdAC17F958D2ee523a2206206994597C13D831ec7";
const USDC = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48";

function token(symbol, address, decimals, amount) {
  return { symbol, address, decimals, amount };
}

const cases = [];
function test(name, fn) {
  cases.push({ name, fn });
}

/* ------------------------------------------------------------ fee buffer */

test("the token fee is buffered by 20% and rounded up, like bufferedGasLimit", () => {
  // Exact multiples of five stay exact; a remainder rounds up to the next unit.
  assert.equal(sweep.bufferedFee(100_000n), 120_000n);
  assert.equal(sweep.bufferedFee(100_001n), 120_002n);
  assert.equal(sweep.bufferedFee(1n), 2n);
  assert.equal(sweep.bufferedFee(0n), 0n);
  assert.equal(sweep.FEE_BUFFER_PERCENT, 20);
});

/* ------------------------------------------------------------ one token */

test("one token: the token step comes first and the native step gets the rest", () => {
  const plan = sweep.planChain({
    chain: "ethereum",
    nativeSymbol: "ETH",
    native: "1000000000000000000",
    nativeDecimals: 18,
    minNativeSend: "0",
    tokens: [token("USDT", USDT, 6, "250000000")],
    fees: { nativeTransfer: "21000", tokenTransfer: "65000" },
  });
  assert.deepEqual(plan.refusals, []);
  assert.equal(plan.steps.length, 2);
  assert.equal(plan.steps[0].kind, "token");
  assert.equal(plan.steps[0].symbol, "USDT");
  assert.equal(plan.steps[0].address, USDT);
  assert.equal(plan.steps[0].amount, "250000000");
  assert.equal(plan.steps[0].fee, "78000");
  assert.equal(plan.steps[1].kind, "native");
  assert.equal(plan.steps[1].amount, "999999999999901000");
  assert.equal(plan.steps[1].fee, "21000");
  assert.equal(plan.tokenFees, "78000");
  assert.equal(plan.nativeFee, "21000");
  assert.equal(plan.nativeRemainder, "999999999999901000");
});

/* ------------------------------------------------------------ two tokens */

test("two tokens: both move in full and the fee pool is doubled", () => {
  const plan = sweep.planChain({
    chain: "ethereum",
    native: "1000000000000000000",
    nativeDecimals: 18,
    minNativeSend: "0",
    tokens: [
      token("USDT", USDT, 6, "250000000"),
      token("USDC", USDC, 6, "12500000"),
    ],
    fees: { nativeTransfer: "21000", tokenTransfer: "65000" },
  });
  assert.deepEqual(plan.refusals, []);
  assert.equal(plan.tokenFees, "156000");
  assert.equal(plan.steps.length, 3);
  assert.deepEqual(plan.steps.map((step) => step.kind), ["token", "token", "native"]);
  assert.equal(plan.steps[1].symbol, "USDC");
  assert.equal(plan.steps[1].amount, "12500000");
  assert.equal(plan.steps[2].amount, "999999999999823000");
});

/* ------------------------------------------------------------- native only */

test("native only: no token step and no token fee", () => {
  const plan = sweep.planChain({
    chain: "tron",
    nativeSymbol: "TRX",
    native: "1000000",
    nativeDecimals: 6,
    minNativeSend: "1",
    tokens: [],
    fees: { nativeTransfer: "1000", tokenTransfer: "500" },
  });
  assert.deepEqual(plan.refusals, []);
  assert.equal(plan.tokenFees, "0");
  assert.equal(plan.steps.length, 1);
  assert.equal(plan.steps[0].kind, "native");
  assert.equal(plan.steps[0].amount, "999000");
  assert.equal(plan.nativeRemainder, "999000");
});

/* ------------------------------------------------- fees exceed the balance */

test("a native balance that covers the raw fees is still refused by the buffer", () => {
  // Two raw token fees of 50000 fit exactly in 100000; the buffered 60000 each
  // do not, and the refusal names the token fee pool.
  const plan = sweep.planChain({
    chain: "tron",
    native: "100000",
    nativeDecimals: 6,
    minNativeSend: "0",
    tokens: [
      token("USDT", USDT, 6, "5000000"),
      token("USDC", USDC, 6, "5000000"),
    ],
    fees: { nativeTransfer: "1000", tokenTransfer: "50000" },
  });
  assert.equal(plan.tokenFees, "120000");
  assert.equal(plan.refusals.length, 1);
  assert.match(plan.refusals[0], /native balance cannot cover the token transfer fees/i);
  assert.match(plan.refusals[0], /120000/);
  assert.deepEqual(plan.steps, [], "a refused plan has no steps to execute");
});

/* ---------------------------------------------------------- zero remainder */

test("a zero native remainder is refused, not swept as a zero send", () => {
  const plan = sweep.planChain({
    chain: "tron",
    native: "141000",
    nativeDecimals: 6,
    minNativeSend: "0",
    tokens: [token("USDT", USDT, 6, "5000000")],
    fees: { nativeTransfer: "21000", tokenTransfer: "100000" },
  });
  // 141000 - 120000 (buffered token fee) - 21000 (native fee) = 0.
  assert.equal(plan.nativeRemainder, "0");
  assert.equal(plan.refusals.length, 1);
  assert.match(plan.refusals[0], /not positive/i);
  assert.deepEqual(plan.steps, []);
});

/* ------------------------------------------------- remainder below minimum */

test("a remainder below the chain minimum is refused; the minimum itself passes", () => {
  const below = sweep.planChain({
    chain: "tron",
    native: "1000000",
    nativeDecimals: 6,
    minNativeSend: "999001",
    tokens: [],
    fees: { nativeTransfer: "1000", tokenTransfer: "500" },
  });
  assert.equal(below.nativeRemainder, "999000");
  assert.equal(below.refusals.length, 1);
  assert.match(below.refusals[0], /below the minimum send/i);

  const atMinimum = sweep.planChain({
    chain: "tron",
    native: "1000000",
    nativeDecimals: 6,
    minNativeSend: "999000",
    tokens: [],
    fees: { nativeTransfer: "1000", tokenTransfer: "500" },
  });
  assert.deepEqual(atMinimum.refusals, []);
  assert.equal(atMinimum.steps.length, 1);
});

/* --------------------------------------------------- token without contract */

test("a token with no SSOT contract is refused and named, never swept", () => {
  const plan = sweep.planChain({
    chain: "ethereum",
    native: "1000000000000000000",
    nativeDecimals: 18,
    minNativeSend: "0",
    tokens: [
      token("USDT", USDT, 6, "250000000"),
      token("SHIB", "", 18, "1000000000000000000"),
    ],
    fees: { nativeTransfer: "21000", tokenTransfer: "65000" },
  });
  assert.equal(plan.refusals.length, 1);
  assert.match(plan.refusals[0], /SHIB is not in the SSOT/i);
  assert.match(plan.refusals[0], /not swept/i);
  assert.deepEqual(plan.steps, []);
  // The valid token is still counted in the reported fee pool.
  assert.equal(plan.tokenFees, "78000");
});

/* ------------------------------------------------------ zero token balance */

test("a zero token balance is skipped, not refused", () => {
  const plan = sweep.planChain({
    chain: "ethereum",
    native: "1000000000000000000",
    nativeDecimals: 18,
    minNativeSend: "0",
    tokens: [
      token("USDC", USDC, 6, "0"),
      token("USDT", USDT, 6, "250000000"),
    ],
    fees: { nativeTransfer: "21000", tokenTransfer: "65000" },
  });
  assert.deepEqual(plan.refusals, []);
  assert.equal(plan.tokenFees, "78000", "only the swept token pays a fee");
  assert.deepEqual(plan.steps.map((step) => step.kind), ["token", "native"]);
  assert.equal(plan.steps[0].symbol, "USDT");
});

/* ---------------------------------------------------------- ordering rule */

test("the ordering invariant holds: every token before the native step", () => {
  const plan = sweep.planChain({
    chain: "ethereum",
    native: "1000000000000000000",
    nativeDecimals: 18,
    minNativeSend: "0",
    tokens: [
      token("USDT", USDT, 6, "250000000"),
      token("USDC", USDC, 6, "12500000"),
    ],
    fees: { nativeTransfer: "21000", tokenTransfer: "65000" },
  });
  const kinds = plan.steps.map((step) => step.kind);
  assert.equal(kinds[kinds.length - 1], "native");
  assert.ok(kinds.slice(0, -1).every((kind) => kind === "token"));
});

/* ------------------------------------------------------- BigInt, no floats */

test("every planned amount is an integer string, computed with BigInt", () => {
  const plan = sweep.planChain({
    chain: "ethereum",
    native: "1000000000000000000",
    nativeDecimals: 18,
    minNativeSend: "0",
    tokens: [token("USDT", USDT, 6, "250000000")],
    fees: { nativeTransfer: "21000", tokenTransfer: "65000" },
  });
  for (const value of [plan.tokenFees, plan.nativeFee, plan.nativeRemainder,
    plan.steps[0].amount, plan.steps[0].fee, plan.steps[1].amount]) {
    assert.equal(typeof value, "string");
    assert.match(value, /^\d+$/);
  }
  // A float would round 2^53 + 1; the planner keeps it exact.
  const big = sweep.planChain({
    chain: "ethereum",
    native: "9007199254740993",
    nativeDecimals: 18,
    minNativeSend: "0",
    tokens: [],
    fees: { nativeTransfer: "1", tokenTransfer: "0" },
  });
  assert.equal(big.nativeRemainder, "9007199254740992");
});

test("planChain refuses a float or negative amount", () => {
  assert.throws(() => sweep.planChain({
    chain: "ethereum",
    native: 1.5,
    nativeDecimals: 18,
    minNativeSend: "0",
    tokens: [],
    fees: { nativeTransfer: "1", tokenTransfer: "0" },
  }), /atomic-unit integer string or BigInt/i);
  assert.throws(() => sweep.planChain({
    chain: "ethereum",
    native: "-1",
    nativeDecimals: 18,
    minNativeSend: "0",
    tokens: [],
    fees: { nativeTransfer: "1", tokenTransfer: "0" },
  }), /non-negative/i);
});

/* ----------------------------------------------------------- formatPlan */

test("formatPlan renders each step with its amount, fee and the remainder", () => {
  const plan = sweep.planChain({
    chain: "ethereum",
    nativeSymbol: "ETH",
    native: "1000000000000000000",
    nativeDecimals: 18,
    minNativeSend: "0",
    tokens: [token("USDT", USDT, 6, "250000000")],
    fees: { nativeTransfer: "21000", tokenTransfer: "65000" },
  });
  const lines = sweep.formatPlan(plan);
  assert.equal(lines.length, 3);
  assert.match(lines[0], /^Step 1: send 250 USDT \(0xdAC17F958D2ee523a2206206994597C13D831ec7\), fee up to 0\.000000000000078 ETH$/);
  assert.match(lines[1], /^Step 2: send 0\.999999999999901 ETH, fee 0\.000000000000021 ETH; the destination receives 0\.999999999999901 ETH$/);
  assert.match(lines[2], /^Fees: 0\.000000000000078 ETH for the token transfers \+ 0\.000000000000021 ETH for the native transfer\.$/);
});

test("formatPlan uses opts.nativeSymbol when the snapshot has none", () => {
  const plan = sweep.planChain({
    chain: "tron",
    native: "1000000",
    nativeDecimals: 6,
    minNativeSend: "0",
    tokens: [],
    fees: { nativeTransfer: "1000", tokenTransfer: "500" },
  });
  const lines = sweep.formatPlan(plan, { nativeSymbol: "TRX" });
  assert.match(lines[0], /send 0\.999 TRX/);
  assert.match(lines[1], /Fees: 0 TRX for the token transfers \+ 0\.001 TRX/);
});

test("formatPlan reports a refused plan as refusal lines and nothing else", () => {
  const plan = sweep.planChain({
    chain: "tron",
    native: "100000",
    nativeDecimals: 6,
    minNativeSend: "0",
    tokens: [
      token("USDT", USDT, 6, "5000000"),
      token("USDC", USDC, 6, "5000000"),
    ],
    fees: { nativeTransfer: "1000", tokenTransfer: "50000" },
  });
  const lines = sweep.formatPlan(plan, { nativeSymbol: "TRX" });
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^Refused: The native balance cannot cover the token transfer fees/);
  assert.equal(lines.some((line) => line.startsWith("Step")), false);
});

/* ---------------------------------------------------------------- runner */

let failed = 0;
for (const { name, fn } of cases) {
  try {
    await fn();
    console.log("ok - " + name);
  } catch (err) {
    failed += 1;
    console.error("not ok - " + name);
    console.error(err && err.stack ? err.stack : err);
  }
}
if (failed) {
  console.error("\n" + failed + " of " + cases.length + " wallet sweep tests failed");
  process.exit(1);
}
console.log("\n" + cases.length + " wallet sweep tests passed");
