// Stablecoin token SSOT: the chain table must validate and emit every USDT/USDC
// contract, and TRON must derive its list from `swap.tokens` so one contract
// lives in one place.
//
// These tests import the generator's pure pieces and load the real data; they
// never run the CLI or write generated files.

import assert from "node:assert/strict";
import test from "node:test";

import { loadData, renderJs, validateTokens } from "./gen-ssot.mjs";

const USDC_ETHEREUM = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48";
const USDT_ETHEREUM = "0xdAC17F958D2ee523a2206206994597C13D831ec7";

function evmChain(tokens) {
  return { slug: "ethereum", family: "evm", tokens };
}

function messageOf(fn) {
  try {
    fn();
  } catch (error) {
    return error.message;
  }
  assert.fail("expected the generator to reject the data");
}

test("valid data emits ethereum USDC+USDT and tron USDT+USDC from swap.tokens", () => {
  const data = loadData();

  const ethereum = data.chains.find((chain) => chain.slug === "ethereum");
  assert.ok(ethereum.tokens, "ethereum carries a tokens list");
  assert.deepEqual(
    ethereum.tokens.map((token) => token.symbol).sort(),
    ["USDC", "USDT"],
  );

  const tron = data.chains.find((chain) => chain.slug === "tron");
  assert.deepEqual(tron.tokens, [
    { symbol: "USDT", address: "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t", decimals: 6 },
    { symbol: "USDC", address: "TEkxiTehnzSmSe2XqrBj4w32RUN966rdz8", decimals: 6 },
  ]);

  new Function(renderJs(data))();
  const bySlug = globalThis.RotorChains.bySlug;
  assert.equal(bySlug.ethereum.tokens.length, 2);
  assert.deepEqual(bySlug.tron.tokens, tron.tokens);
});

test("a malformed EVM token address names the chain and field", () => {
  const message = messageOf(() =>
    validateTokens(evmChain([{ symbol: "USDC", address: "0x1234", decimals: 6 }])),
  );
  assert.match(message, /ethereum/);
  assert.match(message, /tokens\[0\]\.address/);
});

test("a duplicate symbol+address pair is rejected", () => {
  const token = { symbol: "USDT", address: USDT_ETHEREUM, decimals: 6 };
  const message = messageOf(() => validateTokens(evmChain([token, { ...token }])));
  assert.match(message, /ethereum/);
  assert.match(message, /repeats symbol\+address/);
});

test("a fractional decimals value is rejected", () => {
  const message = messageOf(() =>
    validateTokens(evmChain([{ symbol: "USDC", address: USDC_ETHEREUM, decimals: 6.5 }])),
  );
  assert.match(message, /ethereum/);
  assert.match(message, /tokens\[0\]\.decimals/);
});

test("a token symbol other than USDT/USDC is rejected", () => {
  const message = messageOf(() =>
    validateTokens(evmChain([{ symbol: "DAI", address: USDC_ETHEREUM, decimals: 18 }])),
  );
  assert.match(message, /ethereum/);
  assert.match(message, /tokens\[0\]\.symbol/);
});
