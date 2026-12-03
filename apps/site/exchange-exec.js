/* Same-chain execution for /exchange: the approve → swap steps the user
 * reviews and signs locally (tasks §2, design D3).
 *
 * This module is the calldata and pinning layer only. It owns no network and
 * no DOM:
 *  - the stale-quote refusal (an expired quote can never reach calldata);
 *  - the allowance gate (no approve when the router may already spend the
 *    amount);
 *  - the exact approve(spender, amount) and swap calldata with the quote's
 *    `minimum` byte-exact inside it, on both families (EVM 0x-hex, TRON ABI
 *    parameter words);
 *  - the "what you sign" tuple for the review.
 *
 * Signing goes through the existing kernels: `RotorEvmSend.prepareSwap` /
 * `confirmTransaction` for EVM chains and the wasm `tron_unsigned_tx` /
 * `tron_sign_tx` pair for TRON (the wallet's swap card path). No key material
 * ever enters this module; only the signed transaction later leaves the page,
 * broadcast to the SSOT-declared provider.
 *
 * Routers, wrapped contracts and providers come from the SSOT globals
 * (chains.generated.js); this file carries no host or address literal. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(root);
  else root.RotorExchangeExec = factory(root);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (root) {
  'use strict';

  var EVM_SWAP_SELECTOR = '0x38ed1739'; // swapExactTokensForTokens(uint256,uint256,address[],address,uint256)
  var EVM_APPROVE_SELECTOR = '0x095ea7b3'; // approve(address,uint256)
  var EVM_ALLOWANCE_SELECTOR = '0xdd62ed3e'; // allowance(address,address)
  var TRON_SWAP_SELECTOR = '38ed1739';
  var TRON_APPROVE_SELECTOR = '095ea7b3';
  var TRON_ALLOWANCE_SELECTOR = 'dd62ed3e';

  function errorText(err) {
    return err && err.message ? err.message : String(err);
  }

  function isObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
  }

  /* Every amount is a BigInt or an atomic decimal string, never a float. */
  function asAmount(value, what) {
    if (typeof value === 'bigint') return value;
    if (typeof value === 'string' && /^\d+$/.test(value)) return BigInt(value);
    throw new Error('The ' + what + ' must be a BigInt or an atomic decimal string, not ' +
      typeof value + '.');
  }

  function assertQuoteObject(quote) {
    if (!isObject(quote) || !isObject(quote.from) || !isObject(quote.to) ||
        !isObject(quote.from.asset) || !isObject(quote.to.asset)) {
      throw new Error('The quote is malformed; refresh it before signing.');
    }
  }

  /* ---------------------------------------------------------- TTL refusal */

  /* A stale quote is refused before any calldata exists: its minimum would be
   * signed as a stale bound. `now` is injected in tests. */
  function assertQuoteFresh(quote, now) {
    assertQuoteObject(quote);
    var core = root.RotorExchange;
    if (!core || typeof core.quoteExpired !== 'function') {
      throw new Error('RotorExchange is missing; load exchange-core.js first.');
    }
    if (core.quoteExpired(quote, now)) {
      throw new Error('The quote is stale (its lock has expired); refresh it before signing.');
    }
  }

  /* ------------------------------------------------------ allowance gate */

  /* The approve step exists only when the sell asset is a token and its
   * current allowance to the router is below the sell amount. */
  function approveNeeded(allowance, amountIn) {
    var have = asAmount(allowance, 'allowance');
    var need = asAmount(amountIn, 'amount in');
    return have < need;
  }

  /* ----------------------------------------------------------- ABI words */

  function word(value) {
    return BigInt(value).toString(16).padStart(64, '0');
  }

  function evmWord(address) {
    var hex = String(address).trim().replace(/^0x/i, '').toLowerCase();
    if (!/^[0-9a-f]{40}$/.test(hex)) throw new Error('Not an EVM address: ' + address);
    return hex.padStart(64, '0');
  }

  function tronWord(address) {
    var tools = root.RotorKeyTools;
    if (!tools || typeof tools.tronHexAddress !== 'function') {
      throw new Error('RotorKeyTools.tronHexAddress is missing; load key-tools.js first.');
    }
    var hex = tools.tronHexAddress(address);
    return '0'.repeat(24) + hex.slice(2);
  }

  function abiWord(family, address) {
    return family === 'tron' ? tronWord(address) : evmWord(address);
  }

  /* The swap path as addresses: the router sees the native asset as its
   * wrapped contract. Reuses the core route (SSOT wrapped contract) — the
   * executed route is byte-identical to the quoted route. */
  function routerPath(from, to) {
    var core = root.RotorExchange;
    if (!core || typeof core.routePath !== 'function') {
      throw new Error('RotorExchange is missing; load exchange-core.js first.');
    }
    return core.routePath(from, to);
  }

  /* ----------------------------------------------------------- calldata */

  /* swapExactTokensForTokens(uint256 amountIn, uint256 amountOutMin,
   * address[] path, address to, uint256 deadline). The minimum is the
   * quote's own value, byte-exact: this is the whole point of the review. */
  function encodeEvmSwap(amountIn, amountOutMin, path, recipient, deadline) {
    var words = [
      word(asAmount(amountIn, 'amount in')),
      word(asAmount(amountOutMin, 'minimum received')),
      word(32 * 5),
      word(path.length)
    ];
    path.forEach(function (address) {
      words.push(evmWord(address));
    });
    words.push(evmWord(recipient));
    words.push(word(asAmount(deadline, 'deadline')));
    return EVM_SWAP_SELECTOR + words.join('');
  }

  /* The same shape in the TRON parameter encoding: no 0x prefix, ABI words
   * carry the 20-byte address body without the 0x41 prefix. */
  function encodeTronSwapParameter(amountIn, amountOutMin, path, recipient, deadline) {
    var words = [
      word(asAmount(amountIn, 'amount in')),
      word(asAmount(amountOutMin, 'minimum received')),
      word(32 * 5),
      word(path.length)
    ];
    path.forEach(function (address) {
      words.push(tronWord(address));
    });
    words.push(tronWord(recipient));
    words.push(word(asAmount(deadline, 'deadline')));
    return words.join('');
  }

  function encodeEvmApprove(spender, amount) {
    return EVM_APPROVE_SELECTOR + evmWord(spender) + word(asAmount(amount, 'approve amount'));
  }

  function encodeTronApproveParameter(spender, amount) {
    return tronWord(spender) + word(asAmount(amount, 'approve amount'));
  }

  function encodeEvmAllowance(owner, spender) {
    return EVM_ALLOWANCE_SELECTOR + evmWord(owner) + evmWord(spender);
  }

  function encodeTronAllowanceParameter(owner, spender) {
    return tronWord(owner) + tronWord(spender);
  }

  /* ------------------------------------------------------------- plan */

  /* The family-agnostic execution plan. Every value the review will show and
   * the signature will pin is decided here, from the quote alone:
   * `steps` is [approve?, swap], the swap calldata carries the quote's
   * minimum byte-exact, and `pin` is the tuple that must stay identical from
   * review to broadcast. `deadlineMs` (EVM) and `deadline` (TRON) are the
   * chain-level validity of the signed call. */
  function buildPlan(input) {
    var quote = input && input.quote;
    assertQuoteFresh(quote, input.now);
    var from = quote.from.asset;
    var to = quote.to.asset;
    var amountIn = asAmount(quote.from.amount, 'quote input amount');
    if (amountIn <= 0n) throw new Error('The quote input amount is zero; refresh the quote.');
    var minimum = asAmount(quote.to.minimum, 'quote minimum');
    var path = input.path || routerPath(from, to);
    if (!Array.isArray(path) || path.length < 2) {
      throw new Error('The swap route needs at least two addresses.');
    }
    var recipient = input.recipient;
    if (typeof recipient !== 'string' || !recipient) {
      throw new Error('The swap needs the recipient address (the signer).');
    }
    var family = from.family;
    if (family !== 'tron' && family !== 'evm') {
      throw new Error('Same-chain execution supports the tron and evm families, not ' + family + '.');
    }
    var deadlineTtlMs = typeof input.deadlineTtlMs === 'number' &&
      Number.isInteger(input.deadlineTtlMs) && input.deadlineTtlMs > 0
      ? input.deadlineTtlMs
      : 20 * 60 * 1000;
    var at = input.now === undefined ? Date.now() : input.now;
    if (typeof at !== 'number' || !Number.isFinite(at)) {
      throw new Error('The swap deadline needs the current time in milliseconds.');
    }
    var deadline = String(BigInt(Math.floor(at)) + BigInt(deadlineTtlMs));

    var steps = [];
    var allowance = input.allowance === undefined || input.allowance === null
      ? null
      : asAmount(input.allowance, 'allowance');
    var needsApprove = from.native ? false : approveNeeded(allowance, amountIn);
    if (needsApprove) {
      steps.push({
        kind: 'approve',
        family: family,
        token: from.address,
        spender: from.router,
        amount: amountIn.toString()
      });
    }
    var swapCalldata = family === 'tron'
      ? encodeTronSwapParameter(amountIn, minimum, path, recipient, deadline)
      : encodeEvmSwap(amountIn, minimum, path, recipient, deadline);
    var swapStep = {
      kind: 'swap',
      family: family,
      router: from.router,
      value: (from.native ? amountIn : 0n).toString(),
      data: family === 'tron' ? swapCalldata : swapCalldata,
      amountIn: amountIn.toString(),
      amountOutMin: minimum.toString(),
      path: path.slice(),
      recipient: recipient,
      deadline: deadline
    };
    steps.push(swapStep);
    /* The reviewed-and-signed tuple: the minimum inside the calldata must be
     * the quote's minimum, byte for byte. */
    var minWord = word(minimum);
    var calldata = swapStep.data;
    if (calldata.indexOf(minWord) < 0) {
      throw new Error('The swap calldata does not carry the quoted minimum; refusing to build it.');
    }
    return {
      family: family,
      chain: from.chain,
      router: from.router,
      steps: steps,
      approve: needsApprove ? steps[0] : null,
      swap: swapStep,
      pin: {
        amountIn: amountIn.toString(),
        amountOutMin: minimum.toString(),
        path: path.slice(),
        recipient: recipient,
        router: from.router
      },
      deadline: deadline
    };
  }

  return {
    EVM_SWAP_SELECTOR: EVM_SWAP_SELECTOR,
    EVM_APPROVE_SELECTOR: EVM_APPROVE_SELECTOR,
    EVM_ALLOWANCE_SELECTOR: EVM_ALLOWANCE_SELECTOR,
    TRON_SWAP_SELECTOR: TRON_SWAP_SELECTOR,
    TRON_APPROVE_SELECTOR: TRON_APPROVE_SELECTOR,
    TRON_ALLOWANCE_SELECTOR: TRON_ALLOWANCE_SELECTOR,
    assertQuoteFresh: assertQuoteFresh,
    approveNeeded: approveNeeded,
    encodeEvmSwap: encodeEvmSwap,
    encodeTronSwapParameter: encodeTronSwapParameter,
    encodeEvmApprove: encodeEvmApprove,
    encodeTronApproveParameter: encodeTronApproveParameter,
    encodeEvmAllowance: encodeEvmAllowance,
    encodeTronAllowanceParameter: encodeTronAllowanceParameter,
    routerPath: routerPath,
    buildPlan: buildPlan,
    errorText: errorText
  };
});
