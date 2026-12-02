/* EVM same-chain quote adapter: the V2-compatible router's `getAmountsOut`
 * through a public `eth_call` (read-only, no signing, no key).
 *
 * The provider host comes from `data/providers.json` through the generated
 * `window.RotorProviders`; this file carries no URL. The calldata uses the
 * standard selector 0xd06ca61f and the shared `RotorSwap.parseAmountsOut`
 * decodes the uint256[] answer. A JSON-RPC or router failure is explicit and
 * never turned into a zero quote. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(root);
  else root.RotorExchangeQuoteEvm = factory(root);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (root) {
  'use strict';

  var SELECTOR = '0xd06ca61f';
  var FUNCTION_SELECTOR = 'getAmountsOut(uint256,address[])';

  function errorText(err) {
    return err && err.message ? err.message : String(err);
  }

  function chainData(slug) {
    var chains = root.RotorChains;
    var chain = chains && chains.bySlug ? chains.bySlug[slug] : null;
    if (!chain) throw new Error('The SSOT chain data has no ' + slug + ' entry.');
    if (!chain.swap || typeof chain.swap.router !== 'string') {
      throw new Error(chain.name + ' has no router in data/chains.json.');
    }
    return chain;
  }

  function providersFor(slug) {
    var providers = root.RotorProviders;
    var list = providers && providers.byChain ? providers.byChain[slug] : null;
    if (!Array.isArray(list) || list.length === 0) {
      throw new Error('The SSOT provider data has no ' + slug + ' endpoint.');
    }
    return list;
  }

  function swapMaths() {
    var swap = root.RotorSwap;
    if (!swap || typeof swap.parseAmountsOut !== 'function') {
      throw new Error('RotorSwap.parseAmountsOut is missing; load wallet-swap.js first.');
    }
    return swap;
  }

  function word(value) {
    return BigInt(value).toString(16).padStart(64, '0');
  }

  function addressWord(address) {
    var hex = String(address).trim().replace(/^0x/i, '').toLowerCase();
    if (!/^[0-9a-f]{40}$/.test(hex)) throw new Error('Not an EVM address: ' + address);
    return hex.padStart(64, '0');
  }

  /* getAmountsOut(uint256,address[]): selector + amount + offset 64 + length +
   * one 32-byte word per address. */
  function encodeGetAmountsOut(amountIn, path) {
    if (!Array.isArray(path) || path.length < 2) {
      throw new Error('The router path needs at least two addresses.');
    }
    var words = [word(amountIn), word(64), word(path.length)];
    path.forEach(function (address) {
      words.push(addressWord(address));
    });
    return SELECTOR + words.join('');
  }

  function parseRpc(payload, pathLength) {
    if (payload && payload.error) {
      var detail = payload.error.message || JSON.stringify(payload.error);
      throw new Error('The router call failed: ' + detail);
    }
    if (!payload || typeof payload.result !== 'string' || !payload.result) {
      throw new Error('The router returned no eth_call result.');
    }
    return swapMaths().parseAmountsOut(payload.result, pathLength);
  }

  /* One quote across the SSOT providers, in order. The answer starts with the
   * input amount; a router that returns something else is refused. */
  async function quoteEvm(options) {
    var input = options || {};
    var slug = typeof input.chain === 'string' ? input.chain : 'bnb';
    var chain = chainData(slug);
    var router = input.router || (chain.swap && chain.swap.router);
    if (typeof router !== 'string' || !router) {
      throw new Error('The EVM quote needs the router from data/chains.json.');
    }
    var amountIn = typeof input.amountIn === 'bigint'
      ? input.amountIn
      : (typeof input.amountIn === 'string' && /^\d+$/.test(input.amountIn)
        ? BigInt(input.amountIn)
        : null);
    if (amountIn === null) throw new Error('The quote amount must be a BigInt or atomic string.');
    if (amountIn <= 0n) throw new Error('The quote amount must be greater than zero.');
    var path = input.path;
    var data = encodeGetAmountsOut(amountIn, path);
    var providers = providersFor(slug);
    var fetchImpl = input.fetchImpl || root.fetch;
    if (typeof fetchImpl !== 'function') throw new Error('No fetch implementation is available.');
    var lastError = null;
    for (var index = 0; index < providers.length; index += 1) {
      var provider = providers[index];
      try {
        var response = await fetchImpl(provider.url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'eth_call',
            params: [{ to: router, data: data }, 'latest']
          })
        });
        if (!response || !response.ok) {
          throw new Error('HTTP ' + (response ? response.status : 'no response'));
        }
        var payload = await response.json();
        var amounts = parseRpc(payload, path.length);
        if (amounts[0] !== amountIn) {
          throw new Error('The router quote does not start with the input amount.');
        }
        return {
          kind: 'same-chain',
          family: 'evm',
          amountIn: amountIn,
          amounts: amounts,
          expected: amounts[amounts.length - 1],
          selector: SELECTOR,
          router: router,
          path: path.slice(),
          provider: { id: provider.id, label: provider.label, url: provider.url }
        };
      } catch (err) {
        lastError = err;
      }
    }
    throw new Error('The EVM quote failed on every provider: ' + errorText(lastError));
  }

  return {
    FUNCTION_SELECTOR: FUNCTION_SELECTOR,
    SELECTOR: SELECTOR,
    encodeGetAmountsOut: encodeGetAmountsOut,
    quoteEvm: quoteEvm
  };
});
