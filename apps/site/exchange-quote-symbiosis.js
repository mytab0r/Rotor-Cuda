/* Cross-chain quote adapter: Symbiosis `/v2/quote` (read-only, no signing, no key).
 *
 * The provider host comes from the SSOT globals; this file carries no URL.
 * The response shape (per docs.symbiosis.finance and live probes 2026-11-25):
 *   { tokenAmountIn: { amount, token, chainId },
 *     tokenAmountOut: { amount, token, chainId },
 *     tokenAmountOutMin: { amount },
 *     fee: { amount },
 *     fees: [ { amount, token, chainId } ],
 *     route: [ { from, to, protocol } ],
 *     labels: [ string ],
 *     tx: { chainId, to, data, value, feeLimit, from },
 *     estimatedTime: number }
 * A provider failure or a quoted amount below the floor is explicit and never
 * turned into a zero quote. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(root);
  else root.RotorExchangeQuoteSymbiosis = factory(root);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (root) {
  'use strict';

  var ENDPOINT = '/v2/quote';
  var RATE_LIMIT_HZ = 1;

  function errorText(err) {
    return err && err.message ? err.message : String(err);
  }

  function isObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
  }

  function providersFor(slug) {
    var providers = root.RotorProviders;
    var list = providers && providers.byChain ? providers.byChain[slug] : null;
    if (!Array.isArray(list) || list.length === 0) {
      throw new Error('The SSOT provider data has no ' + slug + ' endpoint.');
    }
    return list;
  }

  function chainData(slug) {
    var chains = root.RotorChains;
    var chain = chains && chains.bySlug ? chains.bySlug[slug] : null;
    if (!chain) throw new Error('The SSOT chain data has no ' + slug + ' entry.');
    return chain;
  }

  function parseAmount(value) {
    if (typeof value === 'bigint') return value;
    if (typeof value === 'string' && /^\d+$/.test(value)) return BigInt(value);
    if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return BigInt(value);
    throw new Error('Amount must be a BigInt, atomic string, or safe integer, got ' + typeof value + '.');
  }

  function parseQuoteAmount(obj, field) {
    if (!obj || !isObject(obj) || obj[field] === undefined) {
      throw new Error('The Symbiosis quote is missing ' + field + '.');
    }
    return parseAmount(obj[field]);
  }

  /* The Symbiosis quote response carries the minimum received (tokenAmountOutMin),
   * the expected output (tokenAmountOut.amount), the fee, the route labels,
   * and the TRON calldata (tx) ready for the existing signer. */
  function buildQuote(input, response) {
    var fromChain = input.fromChain;
    var toChain = input.toChain;
    var fromToken = input.fromToken;
    var toToken = input.toToken;
    var amountIn = parseAmount(input.amountIn);
    var slippageBps = typeof input.slippageBps === 'number' ? input.slippageBps : 0;

    var tokenIn = response.tokenAmountIn;
    var tokenOut = response.tokenAmountOut;
    var tokenOutMin = response.tokenAmountOutMin;
    var fee = response.fee;
    var fees = Array.isArray(response.fees) ? response.fees : [];
    var route = Array.isArray(response.route) ? response.route : [];
    var labels = Array.isArray(response.labels) ? response.labels : [];
    var tx = response.tx;
    var estimatedTime = typeof response.estimatedTime === 'number' ? response.estimatedTime : null;

    if (!tokenIn || !tokenOut || !tokenOutMin) {
      throw new Error('The Symbiosis quote is missing required token amount fields.');
    }

    var expected = parseQuoteAmount(tokenOut, 'amount');
    var minimum = parseQuoteAmount(tokenOutMin, 'amount');
    if (minimum > expected) {
      throw new Error('The quoted minimum exceeds the expected output; refusing.');
    }

    var feeAmount = fee ? parseQuoteAmount(fee, 'amount') : 0n;
    var feesText = fees.map(function (f) {
      try { return parseQuoteAmount(f, 'amount').toString(); } catch (e) { return '0'; }
    }).join(',');

    var path = route.map(function (hop) {
      return (hop.from || '') + ' → ' + (hop.to || '');
    }).join(' → ');

    return {
      kind: 'cross-chain',
      family: 'symbiosis',
      fromChain: fromChain,
      toChain: toChain,
      fromToken: fromToken,
      toToken: toToken,
      amountIn: amountIn,
      expected: expected,
      minimum: minimum,
      slippageBps: slippageBps,
      fee: feeAmount.toString(),
      fees: feesText,
      routeLabels: labels.join(' → '),
      path: path,
      tx: tx,
      estimatedTime: estimatedTime,
      fetchedAt: Date.now()
    };
  }

  async function quoteSymbiosis(options) {
    var input = options || {};
    var fromChain = typeof input.fromChain === 'string' ? input.fromChain : 'tron';
    var toChain = typeof input.toChain === 'string' ? input.toChain : 'arbitrum';
    var fromToken = typeof input.fromToken === 'string' ? input.fromToken : 'TRX';
    var toToken = typeof input.toToken === 'string' ? input.toToken : 'USDC';
    var amountIn = typeof input.amountIn === 'bigint'
      ? input.amountIn
      : (typeof input.amountIn === 'string' && /^\d+$/.test(input.amountIn)
        ? BigInt(input.amountIn)
        : null);
    if (amountIn === null) throw new Error('The quote amount must be a BigInt or atomic string.');
    if (amountIn <= 0n) throw new Error('The quote amount must be greater than zero.');

    var slippageBps = typeof input.slippageBps === 'number' ? input.slippageBps : 100;
    if (slippageBps < 0 || slippageBps > 5000) {
      throw new Error('The slippage must be between 0 and 5000 bps.');
    }

    var providers = providersFor(fromChain);
    var fromChainData = chainData(fromChain);
    var toChainData = chainData(toChain);

    var fromChainId = typeof fromChainData.symbiosisChainId === 'string' ? fromChainData.symbiosisChainId : '';
    var toChainId = typeof toChainData.symbiosisChainId === 'string' ? toChainData.symbiosisChainId : '';
    if (!fromChainId || !toChainId) {
      throw new Error('The SSOT chain data is missing symbiosisChainId for ' + fromChain + ' or ' + toChain + '.');
    }

    var fromTokenAddress = '';
    var toTokenAddress = '';
    if (fromToken === 'TRX' && fromChain === 'tron') {
      fromTokenAddress = fromChainData.wtrx || '';
    } else if (fromToken === 'USDT' && fromChain === 'tron') {
      fromTokenAddress = 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t';
    } else if (fromToken === 'USDC' && fromChain === 'tron') {
      fromTokenAddress = 'TEkxiTehnzSmSe2XqrBj4w32RUN966rdz8';
    } else if (fromToken === 'USDC' && fromChain === 'arbitrum') {
      fromTokenAddress = '0xaf88d065e77c8cC2239327C5EDb3A432268e5831';
    } else if (fromToken === 'USDC' && fromChain === 'bnb') {
      fromTokenAddress = '0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d';
    } else if (fromToken === 'USDT' && fromChain === 'bnb') {
      fromTokenAddress = '0x55d398326f99059fF775485246999027B3197955';
    }

    if (toToken === 'USDC' && toChain === 'arbitrum') {
      toTokenAddress = '0xaf88d065e77c8cC2239327C5EDb3A432268e5831';
    } else if (toToken === 'USDC' && toChain === 'bnb') {
      toTokenAddress = '0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d';
    } else if (toToken === 'USDT' && toChain === 'bnb') {
      toTokenAddress = '0x55d398326f99059fF775485246999027B3197955';
    } else if (toToken === 'USDT' && toChain === 'tron') {
      toTokenAddress = 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t';
    } else if (toToken === 'USDC' && toChain === 'tron') {
      toTokenAddress = 'TEkxiTehnzSmSe2XqrBj4w32RUN966rdz8';
    }

    if (!fromTokenAddress || !toTokenAddress) {
      throw new Error('Token address mapping missing for ' + fromToken + ' on ' + fromChain + ' → ' + toToken + ' on ' + toChain);
    }

    var fetchImpl = input.fetchImpl || root.fetch;
    if (typeof fetchImpl !== 'function') throw new Error('No fetch implementation is available.');

    var body = {
      fromChainId: fromChainId,
      toChainId: toChainId,
      fromTokenAddress: fromTokenAddress,
      toTokenAddress: toTokenAddress,
      amount: amountIn.toString(),
      slippage: slippageBps,
      fromAddress: input.fromAddress || '',
      toAddress: input.toAddress || ''
    };

    var lastError = null;
    for (var index = 0; index < providers.length; index += 1) {
      var provider = providers[index];
      var baseUrl = provider.url.replace(/\/+$/, '');
      try {
        var response = await fetchImpl(baseUrl + ENDPOINT, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Accept': 'application/json'
          },
          body: JSON.stringify(body)
        });
        if (!response || !response.ok) {
          var status = response ? response.status : 'no response';
          if (status === 429) {
            throw new Error('Rate limited by Symbiosis (1 req/s per IP).');
          }
          if (status === 400) {
            var errText = await response.text().catch(function () { return ''; });
            if (errText && /too low|amount is too low/i.test(errText)) {
              throw new Error('Amount too low to cover fees (Symbiosis floor).');
            }
          }
          throw new Error('HTTP ' + status);
        }
        var payload = await response.json();
        if (!payload || payload.error) {
          var detail = payload && payload.error ? payload.error.message || JSON.stringify(payload.error) : 'empty response';
          throw new Error('The Symbiosis quote failed: ' + detail);
        }
        return buildQuote(input, payload);
      } catch (err) {
        lastError = err;
      }
    }
    throw new Error('The Symbiosis quote failed on every provider: ' + errorText(lastError));
  }

  return {
    ENDPOINT: ENDPOINT,
    RATE_LIMIT_HZ: RATE_LIMIT_HZ,
    quoteSymbiosis: quoteSymbiosis,
    errorText: errorText
  };
});