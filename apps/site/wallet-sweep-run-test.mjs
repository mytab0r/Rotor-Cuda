// Wallet sweep execution tests (apps/site/wallet-sweep-run.js).
//
// Usage: node apps/site/wallet-sweep-run-test.mjs
//
// No network and no DOM. The cases cover the page's execution contract:
// no plan without the mainnet arm, a destination of the wrong format refused
// through the existing validators, a chain without an address absent from the
// selection, the relay body carrying only signed bytes, the relay fetch
// wrapper intercepting exactly the broadcast, the signed-TRON envelope, the
// receipt states, and a failed step ending its chain without a retry.

import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

require("./chains.generated.js");
require("./amount.js");
require("./key-tools.js");
const evm = require("./wallet-evm.js");
const run = require("./wallet-sweep-run.js");
const planner = require("./wallet-sweep.js");

const EVM_DEST = "0x52908400098527886E0F7030069857D2E4169EE7";
const TRON_DEST = "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t";

const cases = [];
function test(name, fn) {
  cases.push({ name, fn });
}

/* --------------------------------------------------------------- arming */

test("a sweep plan and its confirm refuse without the mainnet arm", () => {
  assert.throws(() => run.assertSweepArmed(false), /not armed/);
  assert.throws(() => run.assertSweepArmed(undefined), /not armed/);
  assert.doesNotThrow(() => run.assertSweepArmed(true));
});

/* ------------------------------------------------- destination validation */

test("an EVM destination is normalized by the existing EVM validator", () => {
  assert.equal(
    run.validateDestination(EVM_DEST, ["evm"], { evm, tron: {} }),
    EVM_DEST.toLowerCase()
  );
  assert.throws(
    () => run.validateDestination("0x1234", ["evm"], { evm, tron: {} }),
    /40 hex characters/
  );
  assert.throws(
    () => run.validateDestination(TRON_DEST, ["evm"], { evm, tron: {} }),
    /40 hex characters/
  );
});

test("a TRON destination is checked by the existing TRON address decoder", () => {
  const keyTools = globalThis.RotorKeyTools;
  assert.equal(run.validateDestination(TRON_DEST, ["tron"], { evm, tron: keyTools }), TRON_DEST);
  assert.throws(
    () => run.validateDestination("Tnot-an-address", ["tron"], { evm, tron: keyTools }),
    /TRON mainnet address/
  );
  assert.throws(
    () => run.validateDestination(EVM_DEST, ["tron"], { evm, tron: keyTools }),
    /TRON mainnet address/
  );
});

test("an empty destination and an empty network selection are refused", () => {
  assert.throws(() => run.validateDestination("  ", ["evm"], { evm }), /Enter the destination/);
  assert.throws(() => run.validateDestination(EVM_DEST, [], { evm }), /at least one network/);
});

/* --------------------------------------------------------- chain selection */

test("an EVM entry sweeps every EVM mainnet and no testnet or TRON chain", () => {
  const slugs = run.chainsForEntry("ethereum").map((chain) => chain.slug);
  assert.deepEqual(slugs, [
    "ethereum",
    "bnb",
    "arbitrum",
    "optimism",
    "base",
    "polygon",
    "avalanche",
    "zksync",
  ]);
  assert.ok(!slugs.includes("sepolia"));
  assert.ok(!slugs.includes("tron"));
});

test("a TRON entry sweeps TRON mainnet only", () => {
  const slugs = run.chainsForEntry("tron").map((chain) => chain.slug);
  assert.deepEqual(slugs, ["tron"]);
});

test("a chain without a sweep address produces no plan target", () => {
  assert.deepEqual(run.chainsForEntry("bitcoin"), []);
  assert.deepEqual(run.chainsForEntry("solana"), []);
  assert.deepEqual(run.chainsForEntry("unknown-chain"), []);
});

test("TRON stablecoins come from its SSOT swap token table, not a page copy", () => {
  const tron = globalThis.RotorChains.bySlug.tron;
  const tokens = run.stablecoinsForChain(tron);
  assert.deepEqual(tokens.map((token) => token.symbol), ["USDT", "USDC"]);
  assert.ok(tokens.every((token) => /^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(token.address)));
  const ethereum = globalThis.RotorChains.bySlug.ethereum;
  assert.deepEqual(
    run.stablecoinsForChain(ethereum).map((token) => token.symbol).sort(),
    ["USDC", "USDT"]
  );
});

test("a token read is bound to the contract address, not the symbol", () => {
  const token = {
    symbol: "USDT",
    address: "0xdAC17F958D2ee523a2206206994597C13D831ec7",
    decimals: 6,
  };
  const wrongSymbol = {
    symbol: "USDC",
    address: "0xdac17f958d2ee523a2206206994597c13d831ec7",
    amount: "42",
  };
  assert.equal(run.matchSweepToken(token, [wrongSymbol], "evm"), wrongSymbol);
  const otherContract = {
    symbol: "USDT",
    address: "0x55d398326f99059fF775485246999027B3197955",
    amount: "99",
  };
  assert.equal(run.matchSweepToken(token, [otherContract], "evm"), null);
  const sameSymbolNoAddress = { symbol: "USDT", amount: "7" };
  assert.equal(run.matchSweepToken(token, [otherContract, sameSymbolNoAddress], "evm"),
    sameSymbolNoAddress);
});

/* ------------------------------------------------------ TRON fee pool */

test("a TRON token fee includes the 345,000 SUN bandwidth burn", () => {
  assert.equal(run.TRON_BANDWIDTH_FEE_SUN, 345000n);
  assert.equal(run.tronTokenFeeSun(50000n), 395000n);
  assert.equal(run.tronTokenFeeSun(0n), 345000n);
  assert.throws(() => run.tronTokenFeeSun(-1n), /negative/);
});

test("the TRON native remainder reserves the token fee including bandwidth", () => {
  const tokenFee = run.tronTokenFeeSun(50000n); // 395,000 SUN
  const plan = planner.planChain({
    chain: "tron",
    nativeSymbol: "TRX",
    native: "1000000",
    nativeDecimals: 6,
    minNativeSend: "1",
    tokens: [{
      symbol: "USDT",
      address: "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t",
      decimals: 6,
      amount: "2500000",
    }],
    fees: { nativeTransfer: "1000", tokenTransfer: tokenFee.toString() },
  });
  // 395000 x 1.2 = 474000; 1,000,000 - 474,000 - 1,000 = 525,000.
  assert.deepEqual(plan.refusals, []);
  assert.equal(plan.tokenFees, "474000");
  assert.equal(plan.nativeRemainder, "525000");

  const refused = planner.planChain({
    chain: "tron",
    nativeSymbol: "TRX",
    native: "400000",
    nativeDecimals: 6,
    minNativeSend: "1",
    tokens: [{
      symbol: "USDT",
      address: "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t",
      decimals: 6,
      amount: "2500000",
    }],
    fees: { nativeTransfer: "1000", tokenTransfer: tokenFee.toString() },
  });
  assert.equal(refused.steps.length, 0);
  assert.match(refused.refusals[0], /cannot cover the token transfer fees/);
});

/* --------------------------------------------------------------- relay */

test("the relay body carries one signed raw transaction and no secret keys", () => {
  const signed = "0x02f8" + "ab".repeat(40);
  const body = run.relayBody(signed);
  assert.deepEqual(Object.keys(body), ["raw"]);
  assert.equal(body.raw, signed);
  const serialized = JSON.stringify(body);
  assert.ok(!/private|secret|seed|passphrase|signature/i.test(serialized));
  assert.equal(run.relayPath("ethereum"), "/api/v1/relay/ethereum");
  assert.equal(run.relayPath("tron"), "/api/v1/relay/tron");
  assert.throws(() => run.relayPath("../etc"), /Unknown relay chain/);
});

test("a non-hex or half-byte relay body is refused", () => {
  assert.throws(() => run.relayBody("0xzz"), /hex/);
  assert.throws(() => run.relayBody("abcdef"), /0x-prefixed hex/);
  assert.throws(() => run.relayBody("0xabc"), /odd number/);
  assert.throws(() => run.relayBody(null), /hex string/);
});

test("the relay fetch wrapper intercepts only eth_sendRawTransaction", async () => {
  const calls = [];
  const reads = [];
  const signed = "0x02f8" + "cd".repeat(20);
  const relayFetch = run.createRelayFetch({
    chain: "ethereum",
    fetchJson(url, init) {
      reads.push({ url, init });
      return Promise.resolve({ result: "0x1" });
    },
    send(body) {
      calls.push(body);
      return Promise.resolve({ result: "0x" + "ef".repeat(32) });
    },
  });

  const broadcast = await relayFetch("https://rpc.example", {
    method: "POST",
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 7,
      method: "eth_sendRawTransaction",
      params: [signed],
    }),
  });
  assert.deepEqual(calls, [{ raw: signed }]);
  assert.equal(broadcast.result, "0x" + "ef".repeat(32));

  const chainId = await relayFetch("https://rpc.example", {
    method: "POST",
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }),
  });
  assert.deepEqual(reads.map((read) => JSON.parse(read.init.body).method), ["eth_chainId"]);
  assert.equal(chainId.result, "0x1");
});

test("a relay error is surfaced verbatim", () => {
  assert.throws(
    () => run.pickRelayResult({ error: "insufficient funds for gas * price + value" }),
    /insufficient funds for gas \* price \+ value/
  );
  assert.throws(() => run.pickRelayResult({ error: { message: "execution reverted" } }),
    /execution reverted/);
  assert.throws(() => run.pickRelayResult(null), /empty answer/);
  assert.equal(run.pickRelayResult({ result: "0xabc" }), "0xabc");
  assert.equal(run.pickRelayResult("0xabc"), "0xabc");
});

/* ------------------------------------------------------ TRON signed envelope */

test("the signed TRON envelope frames raw_data_hex and the 65-byte signature", () => {
  const signed = {
    raw_data_hex: "aabb",
    signature: "11".repeat(65),
  };
  const raw = run.tronSignedRaw(signed);
  assert.equal(
    raw,
    "0x" + "0a02aabb" + "1241" + "11".repeat(65)
  );
  assert.throws(() => run.tronSignedRaw({ raw_data_hex: "aabb", signature: "11" }),
    /65-byte signature/);
  assert.throws(() => run.tronSignedRaw({ raw_data_hex: "zz", signature: "11".repeat(65) }),
    /raw_data_hex/);
});

test("a TRON broadcast refusal is surfaced with its provider message", () => {
  assert.equal(run.assertTronBroadcast({ result: true }).result, true);
  assert.throws(
    () => run.assertTronBroadcast({ code: "CONTRACT_VALIDATE_ERROR", message: "energy is not enough" }),
    /CONTRACT_VALIDATE_ERROR.*energy is not enough/
  );
  assert.throws(() => run.assertTronBroadcast({ result: false }), /rejected the TRON transaction/);
});

/* --------------------------------------------------------------- receipts */

test("an EVM receipt is pending until mined and fails on a zero status", () => {
  assert.deepEqual(run.receiptState("evm", { result: null }), { state: "pending" });
  assert.deepEqual(run.receiptState("evm", { result: { blockNumber: "0x1" } }), { state: "success" });
  assert.equal(run.receiptState("evm", { result: { blockNumber: "0x1", status: "0x1" } }).state,
    "success");
  const reverted = run.receiptState("evm", { result: { blockNumber: "0x1", status: "0x0" } });
  assert.equal(reverted.state, "failed");
  assert.match(reverted.error, /reverted/);
  assert.equal(run.receiptState("evm", { error: { message: "boom" } }).state, "failed");
});

test("a TRON receipt is pending until mined and reports a failed receipt", () => {
  assert.deepEqual(run.receiptState("tron", {}), { state: "pending" });
  assert.deepEqual(run.receiptState("tron", { blockNumber: 42 }), { state: "success" });
  const failed = run.receiptState("tron", {
    blockNumber: 42,
    receipt: { result: "REVERT" },
  });
  assert.equal(failed.state, "failed");
  assert.match(failed.error, /REVERT/);
  assert.equal(run.receiptState("tron", { Error: "node is busy" }).state, "failed");
});

/* ------------------------------------------------------- sequential runner */

test("a failed step stops its chain and nothing after it runs", async () => {
  const seen = [];
  const steps = [{ kind: "token" }, { kind: "token" }, { kind: "native" }];
  const results = await run.runChainSteps("ethereum", steps, async (step, index) => {
    seen.push(index);
    if (index === 1) throw new Error("provider rejected the transfer");
    return { hash: "0x" + String(index).repeat(64) };
  });
  assert.deepEqual(seen, [0, 1]);
  assert.deepEqual(results.map((row) => row.status), ["confirmed", "failed"]);
  assert.match(results[1].error, /provider rejected the transfer/);
  assert.equal(results[0].step.kind, "token");
});

test("a chain with no failed step reports every step and its hash", async () => {
  const steps = [{ kind: "token" }, { kind: "native" }];
  const results = await run.runChainSteps("tron", steps, async (step) => ({
    hash: step.kind + "-hash",
  }));
  assert.deepEqual(results.map((row) => row.status), ["confirmed", "confirmed"]);
  assert.deepEqual(results.map((row) => row.hash), ["token-hash", "native-hash"]);
});

/* ---------------------------------------------------------------- summary */

test("the summary counts transactions and refuses an unexecutable plan", () => {
  const ok = run.summarizePlans([
    { plan: { steps: [{ kind: "token" }, { kind: "native" }], refusals: [] } },
    { plan: { steps: [{ kind: "native" }], refusals: [] } },
  ]);
  assert.equal(ok.chains, 2);
  assert.equal(ok.transactions, 3);
  assert.equal(ok.tokens, 1);
  assert.equal(ok.executable, true);

  const refused = run.summarizePlans([
    { plan: { steps: [], refusals: ["The native balance cannot cover the token transfer fees."] } },
  ]);
  assert.equal(refused.refusals, 1);
  assert.equal(refused.executable, false);

  const errored = run.summarizePlans([{ error: "Reading USDT failed" }]);
  assert.equal(errored.errors, 1);
  assert.equal(errored.executable, false);
});

/* ------------------------------------------------------------------- main */

let failed = 0;
for (const { name, fn } of cases) {
  try {
    await fn();
    console.log("ok - " + name);
  } catch (err) {
    failed += 1;
    console.error("not ok - " + name);
    console.error("  " + (err && err.stack ? err.stack : String(err)));
  }
}
console.log("\n" + (cases.length - failed) + "/" + cases.length + " passed");
if (failed) process.exitCode = 1;
