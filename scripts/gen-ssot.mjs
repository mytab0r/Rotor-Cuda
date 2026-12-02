#!/usr/bin/env node
// Generate the single-source-of-truth chain/provider layer.
//
// Source of truth:
//   - data/chains.json     chain identity (slug, name, symbol, color, decimals,
//                          order, family, explorer)
//   - data/providers.json  per-chain ordered public RPC/API endpoints + groups
//   - data/assets.json     top-10 asset list (rank, chain, contract, ticker)
//
// Outputs:
//   - apps/site/chains.generated.js  ES5 globals for the build-less site
//   - apps/site/assets.generated.js  ES5 global for the top-10 asset list
//   - crates/rotor-core/src/generated/chains.rs  Rust constants for the core
//   - apps/site/site.css             the marked `chains:start` region only
//
// `--check` regenerates every output in memory and exits 1 with a line diff
// summary when a committed output is stale.
//
// `--vendor-lock` regenerates the outputs, then copies every pair in
// data/vendor.lock.json from apps/site to web/public and rewrites the SHA-256
// digests. Digests are over LF-normalized content, so CRLF and LF checkouts
// agree. Run it after every merge (or any apps/site edit) so the lock cannot
// stay stale; `scripts/check-ssot.mjs` still verifies the result.
//
// Node built-ins only; no dependencies, Windows-safe.

import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { CHAINS_REGION } from "./generated-regions.mjs";
import { validateAssets } from "./lib/assets.mjs";

export const REPO_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

const CHAINS_PATH = "data/chains.json";
const PROVIDERS_PATH = "data/providers.json";
const ASSETS_PATH = "data/assets.json";
const VENDOR_LOCK_PATH = "data/vendor.lock.json";
const JS_PATH = "apps/site/chains.generated.js";
const ASSETS_JS_PATH = "apps/site/assets.generated.js";
const RS_PATH = "crates/rotor-core/src/generated/chains.rs";
const CSS_PATH = "apps/site/site.css";
const CSS_START = CHAINS_REGION.start;
const CSS_END = CHAINS_REGION.end;
const COLOR_RE = /^#[0-9a-f]{6}$/;

const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
// A TRON base58check address: `T`, then 33 base58 characters. `wtrx` is the
// wrapped-TRX (WTRX) contract the SunSwap router path uses.
const TRON_ADDRESS_RE = /^T[1-9A-HJ-NP-Za-km-z]{33}$/;
// Stablecoin contracts a chain carries. One list per chain; TRON derives it
// from `swap.tokens` (see deriveSwapTokens), so a contract address has one home.
const TOKEN_SYMBOLS = new Set(["USDT", "USDC"]);
const TOKEN_ADDRESS_RES = new Map([
  ["evm", /^0x[0-9a-fA-F]{40}$/],
  ["solana", /^[1-9A-HJ-NP-Za-km-z]{32,44}$/],
  ["ton", /^[A-Za-z0-9_-]{48}$/],
  ["tron", TRON_ADDRESS_RE],
]);
const FAMILIES = new Set([
  "btc",
  "evm",
  "solana",
  "tron",
  "ton",
  "sui",
  "xrp",
  "ltc",
  "bch",
  "doge",
  "zcash",
]);

function fail(message) {
  throw new Error(message);
}

function readJson(root, relative) {
  let text;
  try {
    text = fs.readFileSync(path.join(root, relative), "utf8");
  } catch (error) {
    fail(`cannot read ${relative}: ${error.message}`);
  }
  try {
    return JSON.parse(text);
  } catch (error) {
    fail(`cannot parse ${relative}: ${error.message}`);
  }
}

function isObject(value) {
  return value && typeof value === "object" && !Array.isArray(value);
}

function isNonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0;
}

function assertHttpsUrl(where, value) {
  if (!isNonEmptyString(value)) fail(`${where} must be a non-empty URL`);
  let url;
  try {
    url = new URL(value);
  } catch {
    fail(`${where} is not a valid URL: ${value}`);
  }
  if (url.protocol !== "https:") fail(`${where} must use https: ${value}`);
  if (url.username || url.password || value.includes("@")) {
    fail(`${where} must not carry credentials: ${value}`);
  }
  const host = url.hostname.toLowerCase();
  if (
    host === "localhost" ||
    host === "0.0.0.0" ||
    host === "::1" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    /^127\./.test(host) ||
    /^10\./.test(host) ||
    /^192\.168\./.test(host) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host)
  ) {
    fail(`${where} must not point at a private host: ${value}`);
  }
  return url;
}

function assertTemplate(where, value, placeholder) {
  assertHttpsUrl(where, value);
  if (!value.endsWith(`{${placeholder}}`)) {
    fail(`${where} must end with {${placeholder}}: ${value}`);
  }
}

function unique(values, where) {
  const seen = new Set();
  for (const value of values) {
    if (seen.has(value)) fail(`${where} repeats ${value}`);
    seen.add(value);
  }
}

// The router token table under a chain entry. One source for the router, the
// wrapped contract and the curated tokens: the page and the tests read this
// through the generated globals and never carry a second copy. The schema is
// family-neutral (`router`, `wrapped`, `tokens`); only the tron and evm
// families can carry it today. An empty token address is the native asset;
// the wrapped contract must be a real address and, on TRON, must reuse the
// chain's `wtrx` so the wrapped asset has one value.
function validateSwap(chain, where) {
  const at = `${where}.swap`;
  const swap = chain.swap;
  if (!isObject(swap)) fail(`${at} must be an object`);
  const addressRe = TOKEN_ADDRESS_RES.get(chain.family);
  if (chain.family !== "tron" && chain.family !== "evm") {
    fail(`${at} is only supported on the tron and evm families, not ${chain.family}`);
  }
  if (typeof swap.router !== "string" || !addressRe.test(swap.router)) {
    fail(`${at}.router must use the ${chain.family} address format: ${swap.router}`);
  }
  if (typeof swap.wrapped !== "string" || !addressRe.test(swap.wrapped)) {
    fail(`${at}.wrapped must use the ${chain.family} address format: ${swap.wrapped}`);
  }
  if (chain.family === "tron") {
    if (typeof chain.wtrx !== "string" || !TRON_ADDRESS_RE.test(chain.wtrx)) {
      fail(`${where}.wtrx must carry the wrapped-TRX contract before ${at}.wrapped`);
    }
    if (swap.wrapped !== chain.wtrx) {
      fail(`${at}.wrapped must equal ${where}.wtrx so the wrapped contract has one value`);
    }
  }
  if (!Array.isArray(swap.tokens) || swap.tokens.length < 2) {
    fail(`${at}.tokens must be an array of at least two tokens`);
  }
  const symbols = new Set();
  const addresses = new Set();
  let native = 0;
  const tokens = [];
  for (const [index, token] of swap.tokens.entries()) {
    const tokenAt = `${at}.tokens[${index}]`;
    if (!isObject(token)) fail(`${tokenAt} must be an object`);
    if (!isNonEmptyString(token.symbol)) fail(`${tokenAt}.symbol must be a non-empty string`);
    if (typeof token.address !== "string") fail(`${tokenAt}.address must be a string (empty for the native asset)`);
    if (token.address) {
      if (!addressRe.test(token.address)) {
        fail(`${tokenAt}.address must use the ${chain.family} address format: ${token.address}`);
      }
    } else {
      native += 1;
      if (token.symbol !== chain.symbol) fail(`${tokenAt} is the native token and must be ${chain.symbol}`);
    }
    if (!Number.isInteger(token.decimals) || token.decimals < 0 || token.decimals > 24) {
      fail(`${tokenAt}.decimals must be an integer between 0 and 24`);
    }
    if (token.symbol === `W${chain.symbol}` &&
        canonicalAddress(chain.family, token.address) !== canonicalAddress(chain.family, swap.wrapped)) {
      fail(`${tokenAt}.address must equal ${at}.wrapped so the wrapped contract has one value`);
    }
    if (symbols.has(token.symbol)) fail(`${at}.tokens repeats symbol ${token.symbol}`);
    symbols.add(token.symbol);
    if (token.address) {
      const key = canonicalAddress(chain.family, token.address);
      if (addresses.has(key)) fail(`${at}.tokens repeats address ${token.address}`);
      addresses.add(key);
    }
    tokens.push({ symbol: token.symbol, address: token.address, decimals: token.decimals });
  }
  if (native > 1) fail(`${at}.tokens carries more than one native token`);
  return { router: swap.router, wrapped: swap.wrapped, tokens };
}

// EVM addresses are hex and case-insensitive; the other families encode
// case-sensitive alphabets, so their values compare verbatim.
function canonicalAddress(family, address) {
  return family === "evm" ? String(address).toLowerCase() : String(address);
}

// A chain's stablecoin contract list. Every entry must be USDT or USDC, carry
// an address in the chain family's own encoding and an integer decimals value;
// a symbol+address pair may appear once. The path in an error names the chain
// slug and the exact field.
export function validateTokenList(chain, list, where = CHAINS_PATH) {
  const at = `${where}.${chain.slug}.tokens`;
  if (!Array.isArray(list) || list.length < 1) {
    fail(`${at} must be a non-empty array`);
  }
  const addressRe = TOKEN_ADDRESS_RES.get(chain.family);
  if (!addressRe) fail(`${at} is not supported on family ${chain.family}`);
  const pairs = new Set();
  const tokens = [];
  for (const [index, token] of list.entries()) {
    const tokenAt = `${at}[${index}]`;
    if (!isObject(token)) fail(`${tokenAt} must be an object`);
    if (typeof token.symbol !== "string" || !TOKEN_SYMBOLS.has(token.symbol)) {
      fail(`${tokenAt}.symbol must be USDT or USDC: ${token.symbol}`);
    }
    if (typeof token.address !== "string" || !addressRe.test(token.address)) {
      fail(`${tokenAt}.address must use the ${chain.family} address format: ${token.address}`);
    }
    if (!Number.isInteger(token.decimals) || token.decimals < 0 || token.decimals > 18) {
      fail(`${tokenAt}.decimals must be an integer between 0 and 18`);
    }
    // EVM addresses are hex and case-insensitive; the other families encode
    // case-sensitive alphabets, so their pairs compare verbatim.
    const address = chain.family === "evm" ? token.address.toLowerCase() : token.address;
    const pair = `${token.symbol}:${address}`;
    if (pairs.has(pair)) fail(`${tokenAt} repeats symbol+address ${token.symbol} ${token.address}`);
    pairs.add(pair);
    tokens.push({ symbol: token.symbol, address: token.address, decimals: token.decimals });
  }
  return tokens;
}

export function validateTokens(chain, where = CHAINS_PATH) {
  return validateTokenList(chain, chain.tokens, where);
}

// A chain with a router already carries its curated contracts under
// `swap.tokens`. Deriving the stablecoin list from that table keeps one address
// value instead of two; the wrapped asset and the native asset are swap tokens,
// not stablecoins, so they drop out.
function deriveSwapTokens(chain, where) {
  if (chain.tokens !== undefined) {
    fail(`${where}.${chain.slug}.tokens must be derived from swap.tokens; keep one list`);
  }
  if (!isObject(chain.swap) || !Array.isArray(chain.swap.tokens)) return null;
  const derived = chain.swap.tokens.filter(
    (token) => isObject(token) && TOKEN_SYMBOLS.has(token.symbol),
  );
  return validateTokenList(chain, derived, where);
}

export function loadData(root = REPO_ROOT) {
  const chainsJson = readJson(root, CHAINS_PATH);
  const providersJson = readJson(root, PROVIDERS_PATH);
  const assetsJson = readJson(root, ASSETS_PATH);

  if (!isObject(chainsJson) || chainsJson.version !== 1 || !Array.isArray(chainsJson.chains)) {
    fail(`${CHAINS_PATH} must be { version: 1, chains: [...] }`);
  }
  if (!isObject(providersJson) || providersJson.version !== 1 ||
      !isObject(providersJson.groups) || !isObject(providersJson.chains)) {
    fail(`${PROVIDERS_PATH} must be { version: 1, groups: {}, chains: {} }`);
  }

  const chains = [];
  const slugs = new Set();
  const orders = new Set();
  for (const [index, chain] of chainsJson.chains.entries()) {
    const where = `${CHAINS_PATH}.chains[${index}]`;
    if (!isObject(chain)) fail(`${where} must be an object`);
    if (!isNonEmptyString(chain.slug) || !SLUG_RE.test(chain.slug)) {
      fail(`${where}.slug must match ${SLUG_RE}`);
    }
    if (slugs.has(chain.slug)) fail(`${CHAINS_PATH} repeats chain slug ${chain.slug}`);
    slugs.add(chain.slug);
    for (const field of ["name", "symbol", "family"]) {
      if (!isNonEmptyString(chain[field])) fail(`${where}.${field} must be a non-empty string`);
    }
    if (!FAMILIES.has(chain.family)) fail(`${where}.family is unknown: ${chain.family}`);
    if (typeof chain.color !== "string" || !COLOR_RE.test(chain.color)) {
      fail(`${where}.color must be a lowercase #rrggbb literal`);
    }
    if (!Number.isInteger(chain.decimals) || chain.decimals < 0 || chain.decimals > 30) {
      fail(`${where}.decimals must be an integer between 0 and 30`);
    }
    if (!Number.isInteger(chain.order) || chain.order < 1) {
      fail(`${where}.order must be a positive integer`);
    }
    if (orders.has(chain.order)) fail(`${CHAINS_PATH} repeats chain order ${chain.order}`);
    orders.add(chain.order);
    if (chain.testnet !== undefined && typeof chain.testnet !== "boolean") {
      fail(`${where}.testnet must be a boolean`);
    }
    assertTemplate(`${where}.explorer`, chain.explorer, "address");
    if (chain.explorerTx !== undefined) assertTemplate(`${where}.explorerTx`, chain.explorerTx, "tx");
    if (chain.wtrx !== undefined &&
        (typeof chain.wtrx !== "string" || !TRON_ADDRESS_RE.test(chain.wtrx))) {
      fail(`${where}.wtrx must be a base58 TRON T-address: ${chain.wtrx}`);
    }
    if (chain.swap !== undefined) {
      if (chain.family !== "tron" && chain.family !== "evm") {
        fail(`${where}.swap is only meaningful for the tron and evm families`);
      }
    }
    const swap = chain.swap === undefined ? null : validateSwap(chain, where);
    let tokens = null;
    if (swap) {
      tokens = deriveSwapTokens(chain, CHAINS_PATH);
    } else if (chain.tokens !== undefined) {
      tokens = validateTokens(chain, CHAINS_PATH);
    }
    const entry = {
      slug: chain.slug,
      name: chain.name,
      symbol: chain.symbol,
      color: chain.color,
      decimals: chain.decimals,
      order: chain.order,
      family: chain.family,
      testnet: chain.testnet === true,
      explorer: chain.explorer,
      explorerTx: chain.explorerTx ?? null,
    };
    if (chain.wtrx !== undefined) entry.wtrx = chain.wtrx;
    if (swap) entry.swap = swap;
    if (tokens) entry.tokens = tokens;
    chains.push(entry);
  }
  chains.sort((left, right) => left.order - right.order);

  const providers = new Map();
  for (const [slug, list] of Object.entries(providersJson.chains)) {
    if (!slugs.has(slug)) fail(`${PROVIDERS_PATH}.chains.${slug} is not a chain in ${CHAINS_PATH}`);
    if (!Array.isArray(list) || list.length === 0) {
      fail(`${PROVIDERS_PATH}.chains.${slug} must be a non-empty array`);
    }
    const ids = [];
    const entries = [];
    for (const [index, provider] of list.entries()) {
      const where = `${PROVIDERS_PATH}.chains.${slug}[${index}]`;
      if (!isObject(provider)) fail(`${where} must be an object`);
      for (const field of ["id", "url", "label"]) {
        if (!isNonEmptyString(provider[field])) fail(`${where}.${field} must be a non-empty string`);
      }
      if (!SLUG_RE.test(provider.id)) fail(`${where}.id must match ${SLUG_RE}`);
      assertHttpsUrl(`${where}.url`, provider.url);
      if (provider.testnet !== undefined && typeof provider.testnet !== "boolean") {
        fail(`${where}.testnet must be a boolean`);
      }
      ids.push(provider.id);
      entries.push({
        id: provider.id,
        url: provider.url,
        label: provider.label,
        testnet: provider.testnet === true,
      });
    }
    unique(ids, `${PROVIDERS_PATH}.chains.${slug}`);
    providers.set(slug, entries);
  }

  const groups = new Map();
  for (const [name, list] of Object.entries(providersJson.groups)) {
    if (!SLUG_RE.test(name)) fail(`${PROVIDERS_PATH}.groups.${name} must match ${SLUG_RE}`);
    if (!Array.isArray(list) || list.length === 0) {
      fail(`${PROVIDERS_PATH}.groups.${name} must be a non-empty array`);
    }
    for (const slug of list) {
      if (!slugs.has(slug)) fail(`${PROVIDERS_PATH}.groups.${name} names unknown chain ${slug}`);
    }
    unique(list, `${PROVIDERS_PATH}.groups.${name}`);
    groups.set(name, list.slice());
  }

  validateTestnets(chains, providers);
  const assets = validateAssets(assetsJson, chains);
  return { chains, providers, groups, slugs, assets };
}

// The TRON flow admits no chain-id check, and Sepolia/BNB testnet/Bitcoin
// testnet have the same risk: a provider URL edit must not silently point a
// testnet page at a mainnet endpoint. Testnet chains and every one of their
// provider entries carry `testnet: true`; the URL must also carry a testnet
// host or path token. The one shared host (`mempool.space`) is accepted only
// because its path starts with `/testnet/`.
const TESTNET_TOKENS = ["nile", "sepolia", "prebsc", "testnet"];

function testnetEndpoint(value) {
  const url = new URL(value);
  const host = url.hostname.toLowerCase();
  const path = `${url.pathname}${url.search}`.toLowerCase();
  return TESTNET_TOKENS.some((token) => host.includes(token) || path.includes(token));
}

function validateTestnets(chains, providers) {
  const mainnetUrls = new Set();
  const mainnetHosts = new Set();
  for (const chain of chains) {
    if (chain.testnet) continue;
    for (const provider of providers.get(chain.slug) || []) {
      mainnetUrls.add(provider.url);
      mainnetHosts.add(new URL(provider.url).hostname.toLowerCase());
    }
  }

  for (const chain of chains) {
    const list = providers.get(chain.slug) || [];
    for (const [index, provider] of list.entries()) {
      const where = `${PROVIDERS_PATH}.chains.${chain.slug}[${index}]`;
      const url = new URL(provider.url);
      const host = url.hostname.toLowerCase();
      const path = `${url.pathname}${url.search}`.toLowerCase();
      if (chain.testnet) {
        if (!provider.testnet) {
          fail(`${where}.testnet must be true because ${chain.slug} is marked testnet`);
        }
        if (!testnetEndpoint(provider.url)) {
          fail(
            `${where} has no testnet marker in host or path (${TESTNET_TOKENS.join(", ")}): ${provider.url}`,
          );
        }
        if (mainnetUrls.has(provider.url)) {
          fail(`${where} reuses a mainnet provider URL: ${provider.url}`);
        }
        if (mainnetHosts.has(host) && !TESTNET_TOKENS.some((token) => path.includes(token))) {
          fail(
            `${where} shares mainnet host ${host} without a testnet path marker: ${provider.url}`,
          );
        }
      } else {
        if (provider.testnet) {
          fail(`${where}.testnet is true on mainnet chain ${chain.slug}`);
        }
        if (testnetEndpoint(provider.url)) {
          fail(`${where} points a mainnet chain at a testnet endpoint: ${provider.url}`);
        }
      }
    }
  }
}

// Preserve the checkout's line endings: Git may hand us CRLF on Windows and LF
// on CI. Every generated line uses the same terminator.
function detectEol(text, fallback = "\n") {
  return text.includes("\r\n") ? "\r\n" : fallback;
}

function withEol(text, eol) {
  return text.replaceAll("\n", eol);
}

function prefixOf(template) {
  const index = template.indexOf("{");
  return index === -1 ? template : template.slice(0, index);
}

export function renderJs(data, eol = "\n") {
  // `data.chains` is already sorted by the canonical `order`; production
  // chains (the 18 site hubs) come before the testnets and drive every
  // consumer-facing list.
  const orders = data.chains
    .filter((chain) => !chain.testnet)
    .map((chain) => chain.slug);
  const bySlug = {};
  for (const chain of data.chains) {
    const entry = {
      slug: chain.slug,
      name: chain.name,
      symbol: chain.symbol,
      color: chain.color,
      decimals: chain.decimals,
      order: chain.order,
      family: chain.family,
      testnet: chain.testnet,
      icon: `chain-${chain.slug}`,
      explorer: chain.explorer,
      explorerPrefix: prefixOf(chain.explorer),
      explorerTx: chain.explorerTx,
      explorerTxPrefix: chain.explorerTx ? prefixOf(chain.explorerTx) : null,
    };
    if (chain.wtrx) entry.wtrx = chain.wtrx;
    if (chain.swap) entry.swap = chain.swap;
    if (chain.tokens) entry.tokens = chain.tokens;
    bySlug[chain.slug] = entry;
  }
  const byChain = {};
  for (const [slug, list] of data.providers) {
    byChain[slug] = list.map((provider) => ({
      id: provider.id,
      url: provider.url,
      label: provider.label,
    }));
  }
  const groups = {};
  for (const [name, list] of data.groups) groups[name] = list;

  const lines = [
    "/* DO NOT EDIT - generated by scripts/gen-ssot.mjs.",
    " * Source of truth: data/chains.json and data/providers.json.",
    " * Run `node scripts/gen-ssot.mjs` after editing either file;",
    " * `node scripts/gen-ssot.mjs --check` fails when this file is stale. */",
    "(function (root) {",
    "  'use strict';",
    `  var CHAIN_ORDER = ${JSON.stringify(orders)};`,
    `  var CHAIN_BY_SLUG = ${JSON.stringify(bySlug, null, 2).replaceAll("\n", "\n  ")};`,
    `  var PROVIDER_GROUPS = ${JSON.stringify(groups, null, 2).replaceAll("\n", "\n  ")};`,
    `  var PROVIDER_BY_CHAIN = ${JSON.stringify(byChain, null, 2).replaceAll("\n", "\n  ")};`,
    "",
    "  function first(slug) {",
    "    var list = PROVIDER_BY_CHAIN[slug];",
    "    return list && list.length ? list[0] : null;",
    "  }",
    "",
    "  function find(slug, id) {",
    "    var list = PROVIDER_BY_CHAIN[slug] || [];",
    "    for (var index = 0; index < list.length; index += 1) {",
    "      if (list[index].id === id) return list[index];",
    "    }",
    "    return null;",
    "  }",
    "",
    "  root.RotorChains = {",
    "    version: 1,",
    "    order: CHAIN_ORDER,",
    "    bySlug: CHAIN_BY_SLUG",
    "  };",
    "  root.RotorProviders = {",
    "    version: 1,",
    "    groups: PROVIDER_GROUPS,",
    "    byChain: PROVIDER_BY_CHAIN,",
    "    first: first,",
    "    find: find",
    "  };",
    "})(typeof globalThis !== 'undefined' ? globalThis : this);",
    "",
  ];
  return withEol(lines.join("\n"), eol);
}

function rustString(value) {
  return JSON.stringify(value);
}

function renderAssetsJs(data, eol = "\n") {
  const assets = data.assets.assets.map((asset) => ({
    rank: asset.rank,
    marketCapRank: asset.marketCapRank,
    symbol: asset.symbol,
    name: asset.name,
    chain: asset.chain,
    contracts: asset.contracts,
    decimals: asset.decimals,
    ticker: asset.ticker,
    pegUsd: asset.pegUsd,
    balance: asset.balance,
    networks: asset.networks,
  }));
  const lines = [
    "/* DO NOT EDIT - generated by scripts/gen-ssot.mjs.",
    " * Source of truth: data/assets.json.",
    " * Run `node scripts/gen-ssot.mjs` after editing it;",
    " * `node scripts/gen-ssot.mjs --check` fails when this file is stale. */",
    "(function (root) {",
    "  'use strict';",
    `  root.RotorAssetsData = ${JSON.stringify({
      version: data.assets.version,
      updated: data.assets.updated,
      rankSource: data.assets.rankSource,
      priceSource: data.assets.priceSource,
      assets,
    }, null, 2).replaceAll("\n", "\n  ")};`,
    "})(typeof globalThis !== 'undefined' ? globalThis : this);",
    "",
  ];
  return withEol(lines.join("\n"), eol);
}

function renderRs(data, eol = "\n") {
  const lines = [
    "// DO NOT EDIT - generated by scripts/gen-ssot.mjs.",
    "// Source of truth: data/chains.json and data/providers.json.",
    "// Run `node scripts/gen-ssot.mjs` after editing either file;",
    "// `node scripts/gen-ssot.mjs --check` fails when this file is stale.",
    "",
    "#[rustfmt::skip]",
    "pub static CHAINS: &[&str] = &[",
  ];
  for (const chain of data.chains) lines.push(`    ${rustString(chain.slug)},`);
  lines.push("];", "");

  lines.push("#[rustfmt::skip]", "pub static CHAINS_MAINNET: &[&str] = &[");
  for (const chain of data.chains) {
    if (chain.testnet) continue;
    lines.push(`    ${rustString(chain.slug)},`);
  }
  lines.push("];", "");

  const tables = [
    ["CHAIN_NAMES", (chain) => [chain.slug, chain.name]],
    ["CHAIN_SYMBOLS", (chain) => [chain.slug, chain.symbol]],
    ["CHAIN_COLORS", (chain) => [chain.slug, chain.color]],
    ["CHAIN_ICONS", (chain) => [chain.slug, `chain-${chain.slug}`]],
    ["CHAIN_FAMILIES", (chain) => [chain.slug, chain.family]],
    ["CHAIN_EXPLORERS", (chain) => [chain.slug, chain.explorer]],
  ];
  for (const [name, map] of tables) {
    lines.push("#[rustfmt::skip]", `pub static ${name}: &[(&str, &str)] = &[`);
    for (const chain of data.chains) {
      const [slug, value] = map(chain);
      lines.push(`    (${rustString(slug)}, ${rustString(value)}),`);
    }
    lines.push("];", "");
  }

  lines.push(
    "#[rustfmt::skip]",
    "pub static CHAIN_DECIMALS: &[(&str, u8)] = &[",
  );
  for (const chain of data.chains) {
    lines.push(`    (${rustString(chain.slug)}, ${chain.decimals}),`);
  }
  lines.push("];", "");

  lines.push(
    "#[rustfmt::skip]",
    "pub static CHAIN_ORDERS: &[(&str, u16)] = &[",
  );
  for (const chain of data.chains) {
    lines.push(`    (${rustString(chain.slug)}, ${chain.order}),`);
  }
  lines.push("];", "");

  lines.push(
    "#[rustfmt::skip]",
    "pub static CHAIN_EXPLORER_TX: &[(&str, &str)] = &[",
  );
  for (const chain of data.chains) {
    if (!chain.explorerTx) continue;
    lines.push(`    (${rustString(chain.slug)}, ${rustString(chain.explorerTx)}),`);
  }
  lines.push("];", "");

  lines.push(
    "#[rustfmt::skip]",
    "pub static PROVIDER_GROUPS: &[(&str, &[&str])] = &[",
  );
  for (const [name, list] of data.groups) {
    lines.push(`    (${rustString(name)}, &[${list.map(rustString).join(", ")}]),`);
  }
  lines.push("];", "");

  lines.push(
    "use super::ProviderEntry;",
    "",
    "#[rustfmt::skip]",
    "pub static PROVIDERS: &[(&str, &[ProviderEntry])] = &[",
  );
  for (const [slug, list] of data.providers) {
    lines.push("    (");
    lines.push(`        ${rustString(slug)},`);
    lines.push("        &[");
    for (const provider of list) {
      lines.push(
        `            (${rustString(provider.id)}, ${rustString(provider.url)}, ${rustString(provider.label)}),`,
      );
    }
    lines.push("        ],");
    lines.push("    ),");
  }
  lines.push("];", "");

  return withEol(lines.join("\n"), eol);
}

// Families whose color classes exist in first-party CSS. The representative
// chain is the first production chain of that family in canonical order.
const CARD_FAMILIES = ["btc", "evm", "tron", "solana", "ltc", "doge", "bch", "xrp"];
const KEY_DOT_FAMILIES = [
  "btc",
  "evm",
  "tron",
  "solana",
  "ltc",
  "doge",
  "bch",
  "xrp",
  "zcash",
  "sui",
  "ton",
];
const MONITOR_FAMILIES = ["evm", "btc", "tron", "solana"];

function familyRepresentatives(data) {
  const byFamily = new Map();
  for (const chain of data.chains) {
    if (chain.testnet) continue;
    if (!byFamily.has(chain.family)) byFamily.set(chain.family, chain.slug);
  }
  for (const family of new Set([...CARD_FAMILIES, ...KEY_DOT_FAMILIES, ...MONITOR_FAMILIES])) {
    if (!byFamily.has(family)) fail(`no production chain carries family ${family}`);
  }
  return byFamily;
}

function renderCssRegion(data, eol = "\n") {
  const families = familyRepresentatives(data);
  const lines = [
    CSS_START,
    "/* DO NOT EDIT - generated by scripts/gen-ssot.mjs from data/chains.json.",
    " * All chain colors live here; first-party CSS and JS read these values. */",
    ":root {",
  ];
  for (const chain of data.chains) {
    lines.push(`  --chain-${chain.slug}: ${chain.color};`);
  }
  lines.push("}");
  for (const family of CARD_FAMILIES) {
    lines.push(`.chain-${family} { --chain-color: var(--chain-${families.get(family)}); }`);
  }
  for (const family of KEY_DOT_FAMILIES) {
    lines.push(`.key-dot-${family} { background: var(--chain-${families.get(family)}); }`);
  }
  for (const family of MONITOR_FAMILIES) {
    const value = `var(--chain-${families.get(family)})`;
    lines.push(`.monitor-chain-${family} { border-color: ${value}; color: ${value}; }`);
  }
  lines.push(CSS_END);
  return withEol(lines.join("\n"), eol);
}

function renderCss(data, actual, eol = "\n") {
  const start = actual.indexOf(CSS_START);
  const end = actual.indexOf(CSS_END);
  if (start === -1 || end === -1 || end < start) {
    fail(`${CSS_PATH} must contain ${CSS_START} and ${CSS_END} markers`);
  }
  return (
    actual.slice(0, start) +
    renderCssRegion(data, eol) +
    actual.slice(end + CSS_END.length)
  );
}

function diffSummary(actual, expected) {
  const actualLines = actual.split("\n");
  const expectedLines = expected.split("\n");
  const length = Math.max(actualLines.length, expectedLines.length);
  let first = -1;
  let changed = 0;
  for (let index = 0; index < length; index += 1) {
    if (actualLines[index] === expectedLines[index]) continue;
    changed += 1;
    if (first === -1) first = index;
  }
  if (first === -1) return null;
  return {
    changed,
    first: first + 1,
    actual: (actualLines[first] ?? "").replace(/\r$/, "").slice(0, 180),
    expected: (expectedLines[first] ?? "").replace(/\r$/, "").slice(0, 180),
  };
}

function readIfExists(root, relative) {
  const full = path.join(root, relative);
  return fs.existsSync(full) ? fs.readFileSync(full, "utf8") : "";
}

function writeIfChanged(root, relative, content) {
  const full = path.join(root, relative);
  if (fs.existsSync(full) && fs.readFileSync(full, "utf8") === content) return false;
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
  return true;
}

// Vendored identity is content after EOL normalization, not raw bytes: a
// Windows checkout writes CRLF while Linux CI sees the same committed LF blob.
// Normalize at the byte level so binary files (the wasm copy) are not decoded
// as UTF-8; only CR in a CRLF pair is dropped.
export function normalizeEolBytes(buffer) {
  const out = Buffer.allocUnsafe(buffer.length);
  let length = 0;
  for (let index = 0; index < buffer.length; index += 1) {
    const value = buffer[index];
    if (value === 0x0d && buffer[index + 1] === 0x0a) continue;
    out[length] = value;
    length += 1;
  }
  return out.subarray(0, length);
}

export function sha256Vendored(full) {
  return createHash("sha256").update(normalizeEolBytes(fs.readFileSync(full))).digest("hex");
}

// A merge that touches apps/site changes every copy in web/public and makes
// the lock digests stale. `--vendor-lock` copies each locked source to its
// target and rewrites the digests, so refreshing after a merge is one command
// instead of hand-editing hashes. Generated outputs are refreshed first.
export function regenerateVendorLock(root = REPO_ROOT) {
  const lock = readJson(root, VENDOR_LOCK_PATH);
  if (!lock || lock.version !== 1 || !Array.isArray(lock.entries)) {
    fail(`${VENDOR_LOCK_PATH} must be { version: 1, entries: [...] }`);
  }
  const copied = [];
  const updated = [];
  for (const [index, entry] of lock.entries.entries()) {
    const where = `${VENDOR_LOCK_PATH}.entries[${index}]`;
    if (!entry || typeof entry.source !== "string" || typeof entry.target !== "string") {
      fail(`${where} needs string source and target`);
    }
    for (const field of ["source", "target"]) {
      const relative = entry[field];
      if (path.isAbsolute(relative) || relative.includes("\\") || relative.split("/").includes("..")) {
        fail(`${where}.${field} must be a relative POSIX path: ${relative}`);
      }
    }
    const source = path.join(root, entry.source);
    const target = path.join(root, entry.target);
    if (!fs.existsSync(source)) fail(`${where}.source does not exist: ${entry.source}`);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(source, target);
    const digest = sha256Vendored(source);
    if (entry.sha256 !== digest) {
      entry.sha256 = digest;
      updated.push(entry.target);
    }
    copied.push(entry.target);
  }
  for (const [index, entry] of (lock.nonCopies || []).entries()) {
    if (!entry || typeof entry.source !== "string") {
      fail(`${VENDOR_LOCK_PATH}.nonCopies[${index}].source must be a string`);
    }
    if (!fs.existsSync(path.join(root, entry.source))) {
      fail(`${VENDOR_LOCK_PATH}.nonCopies[${index}].source does not exist: ${entry.source}`);
    }
  }
  const full = path.join(root, VENDOR_LOCK_PATH);
  const actual = fs.existsSync(full) ? fs.readFileSync(full, "utf8") : "";
  const content = withEol(`${JSON.stringify(lock, null, 2)}\n`, detectEol(actual));
  writeIfChanged(root, VENDOR_LOCK_PATH, content);
  return { copied, updated, entries: lock.entries.length };
}

export function run({ root = REPO_ROOT, check = false } = {}) {
  const data = loadData(root);
  const jsActual = readIfExists(root, JS_PATH);
  const assetsJsActual = readIfExists(root, ASSETS_JS_PATH);
  const rsActual = readIfExists(root, RS_PATH);
  const cssActual = readIfExists(root, CSS_PATH);
  const expectedJs = renderJs(data, detectEol(jsActual));
  const expectedAssetsJs = renderAssetsJs(data, detectEol(assetsJsActual));
  const expectedRs = renderRs(data, detectEol(rsActual));
  const expectedCss = renderCss(data, cssActual, detectEol(cssActual));

  const messages = [];
  const stale = [];
  for (const [relative, actual, expected] of [
    [JS_PATH, jsActual, expectedJs],
    [ASSETS_JS_PATH, assetsJsActual, expectedAssetsJs],
    [RS_PATH, rsActual, expectedRs],
    [CSS_PATH, cssActual, expectedCss],
  ]) {
    const diff = diffSummary(actual, expected);
    if (diff) stale.push({ relative, diff });
  }

  if (check) {
    if (stale.length > 0) {
      for (const { relative, diff } of stale) {
        messages.push(
          `${relative} is stale: ${diff.changed} line(s) differ, first at line ${diff.first}\n` +
            `  expected: ${diff.expected}\n  actual:   ${diff.actual}`,
        );
      }
      messages.push(`ssot:check FAILED (${stale.length} output(s) stale); run: node scripts/gen-ssot.mjs`);
      return { ok: false, stale, messages, data };
    }
    messages.push(
      `ssot:check OK (${data.chains.length} chains, ${data.providers.size} provider tables, ` +
        `${data.groups.size} groups, ${data.assets.assets.length} assets; ${JS_PATH}, ` +
        `${ASSETS_JS_PATH}, ${RS_PATH} and the ${CSS_PATH} region current)`,
    );
    return { ok: true, stale, messages, data };
  }

  const written = [];
  if (writeIfChanged(root, JS_PATH, expectedJs)) written.push(JS_PATH);
  if (writeIfChanged(root, ASSETS_JS_PATH, expectedAssetsJs)) written.push(ASSETS_JS_PATH);
  if (writeIfChanged(root, RS_PATH, expectedRs)) written.push(RS_PATH);
  if (writeIfChanged(root, CSS_PATH, expectedCss)) written.push(CSS_PATH);
  messages.push(
    written.length > 0
      ? `ssot: wrote ${written.join(", ")}`
      : `ssot: already current (${data.chains.length} chains, ${data.providers.size} provider tables)`,
  );
  return { ok: true, stale, messages, written, data };
}

export function main(argv = process.argv.slice(2)) {
  const check = argv.includes("--check");
  const vendorLock = argv.includes("--vendor-lock");
  const unknown = argv.filter((arg) => arg !== "--check" && arg !== "--vendor-lock");
  if (unknown.length > 0 || (check && vendorLock)) {
    if (unknown.length > 0) console.error(`error: unknown argument(s): ${unknown.join(", ")}`);
    else console.error("error: --check and --vendor-lock are mutually exclusive");
    console.error("usage: node scripts/gen-ssot.mjs [--check | --vendor-lock]");
    return 2;
  }
  try {
    if (vendorLock) {
      const generated = run({});
      for (const message of generated.messages) console.log(message);
      const result = regenerateVendorLock();
      console.log(
        `vendor-lock: copied ${result.copied.length} file(s), ` +
          `updated ${result.updated.length} digest(s) of ${result.entries}`,
      );
      return 0;
    }
    const result = run({ check });
    for (const message of result.messages) console.log(message);
    return result.ok ? 0 : 1;
  } catch (error) {
    console.error(`error: ${error.message}`);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  process.exitCode = main();
}
