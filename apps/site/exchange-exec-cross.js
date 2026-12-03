/* Cross-chain execution for /exchange: Symbiosis quote → user signs the
 * source-chain transaction → status polling to completion (tasks §3, design D5).
 *
 * This module is the cross-chain calldata and status layer only. It owns no
 * DOM:
 *  - the stale-quote refusal (an expired quote can never reach calldata);
 *  - the provider's tokenAmountOutMin is the signed minimum (no local
 *    recomputation from tokenAmountOut);
 *  - the exact Symbiosis calldata (tx{to,data,value,feeLimit,from}) on TRON,
 *    EVM calldata on other source chains;
 *  - the "what you sign" tuple for the review;
 *  - status polling through GET /v2/tx/{chainId}/{txHash} until terminal state.
 *
 * Signing goes through the existing kernels: RotorEvmSend.prepareSwap /
 * confirmTransaction for EVM source chains and the wasm tron_unsigned_tx /
 * tron_sign_tx pair for TRON source chains. No key material ever enters this
 * module; only the signed transaction later leaves the page, broadcast to the
 * SSOT-declared provider.
 *
 * Provider URLs and chain IDs come from the SSOT globals; this file carries no
 * host or address literal. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(root);
  else root.RotorExchangeExecCross = factory(root);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (root) {
  'use strict';

  var EVM_SWAP_SELECTOR = '0x38ed1739'; // swapExactTokensForTokens(uint256,uint256,address[],address,uint256)
  var EVM_APPROVE_SELECTOR = '0x095ea7b3';
  var EVM_ALLOWANCE_SELECTOR = '0xdd62ed3e';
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
    if (!isObject(quote) || quote.kind !== 'cross-chain' || quote.family !== 'symbiosis') {
      throw new Error('The quote is not a Symbiosis cross-chain quote; refresh it before signing.');
    }
  }

  /* ---------------------------------------------------------- TTL refusal */

  /* A stale quote is refused before any calldata exists: its minimum would be
   * signed as a stale bound. The Symbiosis quote carries its own fetchedAt and
   * the provider's tokenAmountOutMin (not locally computed). `now` is injected
   * in tests. */
  function assertQuoteFresh(quote, now) {
    assertQuoteObject(quote);
    var fetchedAt = quote.fetchedAt;
    var at = now === undefined ? Date.now() : now;
    if (typeof fetchedAt !== 'number' || !Number.isFinite(fetchedAt) ||
        typeof at !== 'number' || !Number.isFinite(at)) {
      throw new Error('The quote has no fetch time; refresh it before signing.');
    }
    var TTL_MS = 60000; // Symbiosis calldata regenerated every 30s per design
    if (at - fetchedAt > TTL_MS) {
      throw new Error('The Symbiosis quote is stale (older than 60 seconds); refresh it before signing.');
    }
  }

  /* ------------------------------------------------------ allowance gate */

  /* The approve step exists only when the sell asset is a token and its
   * current allowance to the router/spender is below the sell amount. */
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

  /* ----------------------------------------------------------- calldata */

  /* swapExactTokensForTokens(uint256 amountIn, uint256 amountOutMin,
   * address[] path, address to, uint256 deadline). The minimum is the
   * quote's tokenAmountOutMin, byte-exact: this is the whole point of the review. */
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

  /* The family-agnostic execution plan for cross-chain. The Symbiosis quote
   * provides the TRON calldata directly (tx{to,data,value,feeLimit,from}).
   * For EVM source chains we build the approve/swap calldata from the quote. */
  function buildPlan(input) {
    var quote = input && input.quote;
    assertQuoteFresh(quote, input.now);
    var fromChain = quote.fromChain;
    var toChain = quote.toChain;
    var amountIn = asAmount(quote.amountIn, 'quote input amount');
    if (amountIn <= 0n) throw new Error('The quote input amount is zero; refresh the quote.');
    var minimum = asAmount(quote.minimum, 'quote minimum');
    var recipient = input.recipient;
    if (typeof recipient !== 'string' || !recipient) {
      throw new Error('The swap needs the recipient address (the signer).');
    }
    var family = quote.family === 'symbiosis' && quote.fromChain === 'tron' ? 'tron' : 'evm';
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

    if (quote.tx && typeof quote.tx === 'object' && quote.tx.data) {
      /* Symbiosis provides the TRON calldata directly */
      var needsApprove = false;
      if (!quote.fromTokenAddress || quote.fromTokenAddress === '') {
        needsApprove = false;
      } else if (allowance !== null && family === 'tron') {
        needsApprove = approveNeeded(allowance, amountIn);
      } else if (allowance !== null && family === 'evm') {
        needsApprove = approveNeeded(allowance, amountIn);
      }

      if (needsApprove) {
        var spender = quote.tx.to || '';
        if (!spender) throw new Error('The Symbiosis quote tx is missing the spender (to).');
        steps.push({
          kind: 'approve',
          family: family,
          token: quote.fromTokenAddress,
          spender: spender,
          amount: amountIn.toString()
        });
      }

      var swapStep = {
        kind: 'swap',
        family: family,
        router: quote.tx.to,
        value: quote.tx.value || '0',
        data: family === 'tron' ? quote.tx.data : quote.tx.data,
        amountIn: amountIn.toString(),
        amountOutMin: minimum.toString(),
        path: [quote.fromTokenAddress, quote.toTokenAddress].filter(Boolean),
        recipient: recipient,
        deadline: deadline,
        feeLimit: quote.tx.feeLimit,
        chainId: quote.tx.chainId
      };
      steps.push(swapStep);

      var minWord = word(minimum);
      var calldata = swapStep.data;
      if (calldata.indexOf(minWord) < 0) {
        throw new Error('The swap calldata does not carry the quoted minimum; refusing to build it.');
      }

      return {
        family: family,
        chain: fromChain,
        router: quote.tx.to,
        steps: steps,
        approve: needsApprove ? steps[0] : null,
        swap: swapStep,
        pin: {
          amountIn: amountIn.toString(),
          amountOutMin: minimum.toString(),
          path: swapStep.path.slice(),
          recipient: recipient,
          router: quote.tx.to,
          chainId: quote.tx.chainId
        },
        deadline: deadline
      };
    } else {
      /* EVM source chain: build approve/swap from router path */
      var path = input.path;
      if (!Array.isArray(path) || path.length < 2) {
        throw new Error('The swap route needs at least two addresses.');
      }
      var needsApprove = quote.fromTokenAddress && quote.fromTokenAddress !== '' ? approveNeeded(allowance, amountIn) : false;
      if (needsApprove) {
        steps.push({
          kind: 'approve',
          family: 'evm',
          token: quote.fromTokenAddress,
          spender: quote.router || '',
          amount: amountIn.toString()
        });
      }
      var swapCalldata = encodeEvmSwap(amountIn, minimum, path, recipient, deadline);
      var swapStep = {
        kind: 'swap',
        family: 'evm',
        router: quote.router,
        value: '0',
        data: swapCalldata,
        amountIn: amountIn.toString(),
        amountOutMin: minimum.toString(),
        path: path.slice(),
        recipient: recipient,
        deadline: deadline
      };
      steps.push(swapStep);

      var minWord = word(minimum);
      var calldata = swapStep.data;
      if (calldata.indexOf(minWord) < 0) {
        throw new Error('The swap calldata does not carry the quoted minimum; refusing to build it.');
      }

      return {
        family: 'evm',
        chain: fromChain,
        router: quote.router,
        steps: steps,
        approve: needsApprove ? steps[0] : null,
        swap: swapStep,
        pin: {
          amountIn: amountIn.toString(),
          amountOutMin: minimum.toString(),
          path: path.slice(),
          recipient: recipient,
          router: quote.router
        },
        deadline: deadline
      };
    }
  }

  /* ------------------------------------------------------- status polling */

  /* Poll the Symbiosis status endpoint until a terminal state. The provider
   * owns the exception states (under/over-payment, expiry); we only display
   * what the provider returns. */
  async function pollStatus(input) {
    var quote = input.quote;
    var txHash = input.txHash;
    var fetchImpl = input.fetchImpl || root.fetch;
    if (typeof fetchImpl !== 'function') throw new Error('No fetch implementation is available.');

    var fromChainData = root.RotorChains && root.RotorChains.bySlug ? root.RotorChains.bySlug[quote.fromChain] : null;
    if (!fromChainData) throw new Error('Source chain data missing for ' + quote.fromChain);

    var chainId = quote.tx && quote.tx.chainId ? quote.tx.chainId : fromChainData.symbiosisChainId;
    if (!chainId) throw new Error('No Symbiosis chainId for ' + quote.fromChain);

    var providers = root.RotorProviders && root.RotorProviders.byChain ? root.RotorProviders.byChain[quote.fromChain] : null;
    if (!Array.isArray(providers) || providers.length === 0) {
      throw new Error('No provider for ' + quote.fromChain);
    }
    var baseUrl = providers[0].url.replace(/\/+$/, '');

    var deadline = Date.now() + 5 * 60 * 1000; // 5 minute max polling
    var lastStatus = null;

    while (Date.now() < deadline) {
      try {
        var response = await fetchImpl(baseUrl + '/v2/tx/' + chainId + '/' + txHash, {
          method: 'GET',
          headers: { 'Accept': 'application/json' }
        });
        if (!response || !response.ok) {
          throw new Error('Status check HTTP ' + (response ? response.status : 'no response'));
        }
        var payload = await response.json();
        var status = payload && payload.status ? payload.status : 'unknown';
        if (status !== lastStatus) {
          lastStatus = status;
        }
        if (status === 'success' || status === 'completed' || status === 'done') {
          return { status: 'completed', payload: payload };
        }
        if (status === 'failed' || status === 'reverted' || status === 'error') {
          var reason = payload && payload.error ? payload.error : 'Transaction failed on chain';
          return { status: 'failed', payload: payload, reason: reason };
        }
        if (status === 'pending' || status === 'processing' || status === 'waiting') {
          await new Promise(function (resolve) { setTimeout(resolve, 5000); });
          continue;
        }
        /* Unknown status: keep polling */
        await new Promise(function (resolve) { setTimeout(resolve, 5000); });
      } catch (err) {
        throw new Error('Status polling failed: ' + errorText(err));
      }
    }
    return { status: 'timeout', payload: null, reason: 'Status polling timed out after 5 minutes' };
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
    buildPlan: buildPlan,
    pollStatus: pollStatus,
    errorText: errorText
  };
});