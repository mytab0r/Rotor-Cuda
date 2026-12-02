/* TRON same-chain quote adapter: SunSwap V2 `getAmountsOut` through TronGrid's
 * `triggerconstantcontract` (read-only, no signing, no key).
 *
 * The provider host comes from `data/providers.json` through the generated
 * `window.RotorProviders`; this file carries no URL. Addresses are encoded
 * with `RotorKeyTools.tronHexAddress` and the ABI uint256[] answer is decoded
 * by the shared `RotorSwap.parseAmountsOut`. A provider failure is explicit
 * and never turned into a zero quote. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(root);
  else root.RotorExchangeQuoteTron = factory(root);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (root) {
  'use strict';

  var SELECTOR = 'd06ca61f';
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

  function keyTools() {
    var tools = root.RotorKeyTools;
    if (!tools || typeof tools.tronHexAddress !== 'function') {
      throw new Error('RotorKeyTools.tronHexAddress is missing; load key-tools.js first.');
    }
    return tools;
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
    var hex = keyTools().tronHexAddress(address);
    return '0'.repeat(24) + hex.slice(2);
  }

  /* getAmountsOut(uint256,address[]): amount, offset, length, padded
   * addresses. The parameter excludes the 0x41 chain prefix, as the wallet's
   * constant calls do. */
  function encodeGetAmountsOut(amountIn, path) {
    if (!Array.isArray(path) || path.length < 2) {
      throw new Error('The router path needs at least two addresses.');
    }
    var words = [word(amountIn), word(64), word(path.length)];
    path.forEach(function (address) {
      words.push(addressWord(address));
    });
    return words.join('');
  }

  /* TronGrid rejects the all-zero owner on a constant call, and getAmountsOut
   * does not read msg.sender. The router itself is an existing account from
   * the SSOT, so it is the honest owner for this simulation. */
  function constantBody(router, parameter) {
    var hexRouter = keyTools().tronHexAddress(router);
    return {
      owner_address: hexRouter,
      contract_address: hexRouter,
      function_selector: FUNCTION_SELECTOR,
      parameter: parameter,
      visible: false
    };
  }

  function decodeMessage(message) {
    if (typeof message !== 'string' || !/^[0-9a-fA-F]+$/.test(message) ||
        message.length % 2 !== 0) {
      return message || '';
    }
    try {
      var bytes = [];
      for (var index = 0; index < message.length; index += 2) {
        bytes.push(parseInt(message.slice(index, index + 2), 16));
      }
      return String.fromCharCode.apply(null, bytes) || message;
    } catch (err) {
      return message;
    }
  }

  function parseResponse(response, pathLength) {
    if (response && response.result && response.result.result === false) {
      var message = decodeMessage(response.result.message || '');
      throw new Error('The router call reverted' + (message ? ': ' + message : '.'));
    }
    var results = response && response.constant_result;
    if (!Array.isArray(results) || typeof results[0] !== 'string' || !results[0]) {
      var empty = response && response.result && response.result.message
        ? ' (' + decodeMessage(response.result.message) + ')'
        : '';
      throw new Error('The router returned no getAmountsOut data' + empty + '.');
    }
    return swapMaths().parseAmountsOut(results[0], pathLength);
  }

  /* One quote across the SSOT providers, in order. The answer starts with the
   * input amount; a router that returns something else is refused. */
  async function quoteTron(options) {
    var input = options || {};
    var slug = typeof input.chain === 'string' ? input.chain : 'tron';
    var chain = chainData(slug);
    var router = input.router || (chain.swap && chain.swap.router);
    if (typeof router !== 'string' || !router) {
      throw new Error('The TRON quote needs the router from data/chains.json.');
    }
    var amountIn = typeof input.amountIn === 'bigint'
      ? input.amountIn
      : (typeof input.amountIn === 'string' && /^\d+$/.test(input.amountIn)
        ? BigInt(input.amountIn)
        : null);
    if (amountIn === null) throw new Error('The quote amount must be a BigInt or atomic string.');
    if (amountIn <= 0n) throw new Error('The quote amount must be greater than zero.');
    var path = input.path;
    var parameter = encodeGetAmountsOut(amountIn, path);
    var body = constantBody(router, parameter);
    var providers = providersFor(slug);
    var fetchImpl = input.fetchImpl || root.fetch;
    if (typeof fetchImpl !== 'function') throw new Error('No fetch implementation is available.');
    var lastError = null;
    for (var index = 0; index < providers.length; index += 1) {
      var provider = providers[index];
      try {
        var response = await fetchImpl(provider.url + '/wallet/triggerconstantcontract', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify(body)
        });
        if (!response || !response.ok) {
          throw new Error('HTTP ' + (response ? response.status : 'no response'));
        }
        var payload = await response.json();
        var amounts = parseResponse(payload, path.length);
        if (amounts[0] !== amountIn) {
          throw new Error('The router quote does not start with the input amount.');
        }
        return {
          kind: 'same-chain',
          family: 'tron',
          amountIn: amountIn,
          amounts: amounts,
          expected: amounts[amounts.length - 1],
          selector: '0x' + SELECTOR,
          router: router,
          path: path.slice(),
          provider: { id: provider.id, label: provider.label, url: provider.url }
        };
      } catch (err) {
        lastError = err;
      }
    }
    throw new Error('The TRON quote failed on every provider: ' + errorText(lastError));
  }

  return {
    FUNCTION_SELECTOR: FUNCTION_SELECTOR,
    SELECTOR: '0x' + SELECTOR,
    encodeGetAmountsOut: encodeGetAmountsOut,
    constantBody: constantBody,
    quoteTron: quoteTron
  };
});
