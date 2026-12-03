/* Exchange catalog, pair legality and the one quote abstraction (design D1).
 *
 * Pure browser/Node code: no DOM, no network, no provider URL. Assets come
 * from `data/chains.json` through the generated `window.RotorChains` global;
 * the adapters (exchange-quote-tron.js / exchange-quote-evm.js) own the wire
 * calls and hand the expected amount back to `makeQuote`.
 *
 * Every amount is a BigInt (or a decimal atomic string) end to end. The
 * minimum is exact integer arithmetic: a float would round the bound that the
 * signature later pins. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(root);
  else root.RotorExchange = factory(root);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (root) {
  'use strict';

  var BPS_SCALE = 10000;
  var BPS_PER_PERCENT = 100;
  var MAX_SLIPPAGE_BPS = 5000;
  var DEFAULT_TTL_MS = 60000;
  /* 0.5% = 50 bps. The page renders this value instead of duplicating it in
   * the markup. */
  var DEFAULT_SLIPPAGE = '0.5';
  var EXCHANGE_ASSETS = ['tron', 'evm'];
var CROSS_CHAIN_ASSETS = ['tron', 'evm', 'arbitrum', 'bnb', 'ethereum', 'optimism', 'base', 'polygon', 'avalanche', 'zksync'];

  function errorText(err) {
    return err && err.message ? err.message : String(err);
  }

  function chainTable() {
    var chains = root.RotorChains;
    if (!chains || !chains.bySlug) {
      throw new Error('The SSOT chain data is missing. Load chains.generated.js ' +
        '(run node scripts/gen-ssot.mjs) before exchange-core.js.');
    }
    return chains;
  }

  function isObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
  }

  /* EVM addresses are hex and case-insensitive; TRON base58 is not. */
  function canonical(family, address) {
    return family === 'evm' ? String(address).toLowerCase() : String(address);
  }

  function assetId(chain, symbol, address) {
    return chain + ':' + (address ? address : symbol);
  }

  /* ---------------------------------------------------------------- catalog */

  /* Native assets plus the router-listed tokens (or the stablecoin list when a
   * chain has no router yet). An empty token address is the native asset and is
   * merged into the chain's native entry instead of appearing twice. Testnets
   * are not part of the public exchange. */
  function buildCatalog(chains) {
    var table = chains || chainTable();
    var bySlug = table.bySlug || {};
    var order = Array.isArray(table.order) ? table.order : Object.keys(bySlug);
    var assets = [];
    order.forEach(function (slug) {
      var chain = bySlug[slug];
      if (!chain || chain.testnet === true) return;
      var swap = isObject(chain.swap) ? chain.swap : null;
      var tokens = swap && Array.isArray(swap.tokens)
        ? swap.tokens
        : (Array.isArray(chain.tokens) ? chain.tokens : []);
      var wrapped = swap && typeof swap.wrapped === 'string' ? swap.wrapped : '';
      var routable = Boolean(swap && typeof swap.router === 'string' && swap.router &&
        wrapped && EXCHANGE_ASSETS.indexOf(chain.family) !== -1);
      /* The wrapped hop is named by the SSOT token that carries its address,
       * never by concatenating "W" with the native symbol. */
      var wrappedSymbol = '';
      if (wrapped) {
        for (var index = 0; index < tokens.length; index += 1) {
          var candidate = tokens[index];
          if (isObject(candidate) && typeof candidate.symbol === 'string' &&
              typeof candidate.address === 'string' &&
              canonical(chain.family, candidate.address) === canonical(chain.family, wrapped)) {
            wrappedSymbol = candidate.symbol;
            break;
          }
        }
      }
      assets.push({
        id: assetId(slug, chain.symbol, ''),
        chain: slug,
        chainName: chain.name,
        nativeSymbol: chain.symbol,
        symbol: chain.symbol,
        address: '',
        decimals: chain.decimals,
        native: true,
        family: chain.family,
        router: routable ? swap.router : '',
        wrapped: wrapped,
        wrappedSymbol: wrappedSymbol,
        routable: routable
      });
      var seen = new Set();
      tokens.forEach(function (token) {
        if (!isObject(token) || typeof token.symbol !== 'string') return;
        if (typeof token.address !== 'string' || token.address === '') return;
        var key = canonical(chain.family, token.address);
        if (seen.has(key)) return;
        seen.add(key);
        assets.push({
          id: assetId(slug, token.symbol, token.address),
          chain: slug,
          chainName: chain.name,
          nativeSymbol: chain.symbol,
          symbol: token.symbol,
          address: token.address,
          decimals: token.decimals,
          native: false,
          family: chain.family,
          router: routable ? swap.router : '',
          wrapped: wrapped,
          wrappedSymbol: wrappedSymbol,
          routable: routable
        });
      });
    });
    return assets;
  }

  function catalog() {
    return buildCatalog(chainTable());
  }

  function assetKey(asset) {
    if (!isObject(asset)) throw new Error('An exchange asset is missing.');
    if (asset.id) return asset.id;
    return assetId(asset.chain, asset.symbol, asset.address || '');
  }

  function findAsset(id, assets) {
    var list = assets || catalog();
    for (var index = 0; index < list.length; index += 1) {
      if (assetKey(list[index]) === id) return list[index];
    }
    return null;
  }

  /* ------------------------------------------------------------ pair check */

  function sameUnderlying(from, to) {
    var fromAddress = from.native ? '' : canonical(from.family, from.address);
    var toAddress = to.native ? '' : canonical(to.family, to.address);
    if (fromAddress === toAddress) return true;
    var wrapped = from.family === to.family && from.wrapped ? canonical(from.family, from.wrapped) : '';
    if (!wrapped) return false;
    return (from.native && toAddress === wrapped) || (to.native && fromAddress === wrapped);
  }

  /* D2: a pair is legal only when both assets come from the catalog.
   * Same-chain: both on the same chain with a configured router.
   * Cross-chain: different chains, handled by the Symbiosis adapter.
   * "No route" is an explicit answer, never a zero. */
  function checkPair(from, to) {
    if (!from || !to) return { legal: false, reason: 'Choose both assets.' };
    if (from.chain !== to.chain) {
      // Cross-chain: check if Symbiosis can route this pair
      var crossChainFrom = CROSS_CHAIN_ASSETS.indexOf(from.chain) !== -1 || CROSS_CHAIN_ASSETS.indexOf(from.family) !== -1;
      var crossChainTo = CROSS_CHAIN_ASSETS.indexOf(to.chain) !== -1 || CROSS_CHAIN_ASSETS.indexOf(to.family) !== -1;
      if (crossChainFrom && crossChainTo) {
        return { legal: true, reason: '', crossChain: true };
      }
      return {
        legal: false,
        reason: 'Cross-chain quotes are not available for ' + from.chainName + ' → ' + to.chainName + '.'
      };
    }
    if (sameUnderlying(from, to)) {
      return { legal: false, reason: 'The two sides are the same asset; there is no swap.' };
    }
    if (!from.routable || !to.routable) {
      return {
        legal: false,
        reason: 'No router is configured for ' + from.chainName + '; this pair has no route.'
      };
    }
    return { legal: true, reason: '', crossChain: false };
  }

  /* The router sees the native asset as its wrapped contract. The middle hop
   * keeps one universal path shape on both families: [in, wrapped, out].
   * For cross-chain, the path is provided by the Symbiosis adapter. */
  function routePath(from, to) {
    var pair = checkPair(from, to);
    if (!pair.legal) throw new Error(pair.reason);
    if (pair.crossChain) {
      // Cross-chain path is handled by the Symbiosis adapter
      return [from.address || from.wrapped, to.address || to.wrapped].filter(Boolean);
    }
    var wrapped = from.wrapped;
    if (typeof wrapped !== 'string' || !wrapped) {
      throw new Error('The chain swap data carries no wrapped contract.');
    }
    var fromAddress = from.native ? wrapped : from.address;
    var toAddress = to.native ? wrapped : to.address;
    var path = [fromAddress, wrapped, toAddress].filter(function (address, index, list) {
      return index === 0 || canonical(from.family, address) !== canonical(from.family, list[index - 1]);
    });
    if (path.length < 2) throw new Error('The router path needs at least two addresses.');
    return path;
  }

  /* ------------------------------------------------------- min received */

  function asAmount(value, what) {
    if (typeof value === 'bigint') return value;
    if (typeof value === 'string' && /^\d+$/.test(value)) return BigInt(value);
    throw new Error('The ' + what + ' must be a BigInt or an atomic decimal string, not ' +
      typeof value + '.');
  }

  function assertSlippage(slippageBps) {
    if (typeof slippageBps !== 'number' || !Number.isInteger(slippageBps)) {
      throw new Error('The slippage must be an integer number of basis points, not ' +
        typeof slippageBps + '.');
    }
    if (slippageBps < 0 || slippageBps > MAX_SLIPPAGE_BPS) {
      throw new Error('The slippage must be between 0 and ' + MAX_SLIPPAGE_BPS +
        ' bps; got ' + slippageBps + '.');
    }
  }

  /* Floor the expected output by the slippage in basis points. Exact BigInt
   * arithmetic: the result is the bound the signature later pins. */
  function minimumOut(expected, slippageBps) {
    var amount = asAmount(expected, 'expected amount');
    if (amount < 0n) throw new Error('The expected amount must not be negative.');
    assertSlippage(slippageBps);
    return (amount * BigInt(BPS_SCALE - slippageBps)) / BigInt(BPS_SCALE);
  }

  /* A percent string to basis points without a float round trip: `0.5` -> 50,
   * `12.34` -> 1234. Two fraction digits are the basis-point resolution. */
  function parseSlippage(text) {
    var value = typeof text === 'string' ? text.trim() : '';
    if (!value) throw new Error('Enter a slippage percentage (for example 0.5).');
    if (value.charAt(0) === '-') throw new Error('The slippage cannot be negative.');
    var match = /^(\d+)(?:\.(\d+))?$/.exec(value);
    if (!match) throw new Error('Enter the slippage as a percent number (for example 0.5).');
    var fraction = match[2] || '';
    if (fraction.length > 2) {
      throw new Error('The slippage precision is two decimal places (one basis point) at most.');
    }
    var bps = Number(match[1]) * BPS_PER_PERCENT + Number((fraction + '00').slice(0, 2));
    if (!Number.isSafeInteger(bps)) throw new Error('The slippage percent is too large.');
    if (bps > MAX_SLIPPAGE_BPS) throw new Error('The slippage must be between 0 and 50 percent.');
    return bps;
  }

  /* ---------------------------------------------------------------- quote */

  function quoteId(createdAt) {
    quoteId.counter = (quoteId.counter || 0) + 1;
    return 'q-' + createdAt.toString(36) + '-' + quoteId.counter;
  }

  function amountOf(side, fallback, what) {
    if (isObject(side) && side.amount !== undefined) return asAmount(side.amount, what);
    if (fallback !== undefined) return asAmount(fallback, what);
    throw new Error('The quote needs the ' + what + '.');
  }

  /* Build the D1 quote object from the adapter's expected amount. The caller
   * never reaches into a router or a provider through this object. */
  function makeQuote(input) {
    if (!isObject(input)) throw new Error('The quote input is missing.');
    var fromAsset = isObject(input.from) && input.from.asset ? input.from.asset : input.from;
    var toAsset = isObject(input.to) && input.to.asset ? input.to.asset : input.to;
    var pair = checkPair(fromAsset, toAsset);
    if (!pair.legal) throw new Error(pair.reason);
    var amountIn = amountOf(input.from, input.amount, 'input amount');
    if (amountIn <= 0n) throw new Error('The input amount must be greater than zero.');
    var expected = asAmount(input.expected, 'expected amount');
    if (expected <= 0n) throw new Error('The router returned no output for this route.');
    if (!Array.isArray(input.path) || input.path.length < 2) {
      throw new Error('The quote needs a route path with at least two assets.');
    }
    var slippageBps = input.slippageBps === undefined ? 0 : input.slippageBps;
    var minimum = input.minimum === undefined
      ? minimumOut(expected, slippageBps)
      : minimumOut(asAmount(input.minimum, 'minimum amount'), 0);
    var route = isObject(input.route) ? input.route : {};
    var fees = isObject(input.fees) ? input.fees : {};
    var createdAt = input.now === undefined ? Date.now() : input.now;
    if (typeof createdAt !== 'number' || !Number.isFinite(createdAt)) {
      throw new Error('The quote needs a valid creation time.');
    }
    var ttlMs = input.ttlMs === undefined ? DEFAULT_TTL_MS : input.ttlMs;
    if (typeof ttlMs !== 'number' || !Number.isInteger(ttlMs) || ttlMs <= 0) {
      throw new Error('The quote needs a positive integer TTL in milliseconds.');
    }
    return {
      id: quoteId(createdAt),
      createdAt: createdAt,
      ttlMs: ttlMs,
      slippageBps: slippageBps,
      from: {
        asset: fromAsset,
        network: fromAsset.chain,
        amount: amountIn.toString()
      },
      to: {
        asset: toAsset,
        network: toAsset.chain,
        expected: expected.toString(),
        minimum: minimum.toString()
      },
      route: {
        kind: typeof route.kind === 'string' ? route.kind : 'same-chain',
        path: input.path.map(function (hop) {
          return isObject(hop) ? String(hop.symbol || hop.address || '') : String(hop);
        }),
        provider: typeof route.provider === 'string' ? route.provider : ''
      },
      fees: {
        network: typeof fees.network === 'string' ? fees.network : '',
        provider: typeof fees.provider === 'string' ? fees.provider : '',
        ours: typeof fees.ours === 'string' ? fees.ours : ''
      }
    };
  }

  /* D3: the quote is locked for ttlMs; at the boundary it is expired and must
   * be refreshed before it could be signed. `now` is injected in tests. */
  function quoteExpired(quote, now) {
    if (!isObject(quote) || typeof quote.createdAt !== 'number' ||
        typeof quote.ttlMs !== 'number') {
      throw new Error('The quote has no creation time or TTL.');
    }
    var at = now === undefined ? Date.now() : now;
    if (typeof at !== 'number' || !Number.isFinite(at)) {
      throw new Error('The countdown needs the current time in milliseconds.');
    }
    return at - quote.createdAt >= quote.ttlMs;
  }

  function remainingMs(quote, now) {
    var at = now === undefined ? Date.now() : now;
    if (quoteExpired(quote, at)) return 0;
    return quote.createdAt + quote.ttlMs - at;
  }

  /* --------------------------------------------------------------- render */

  function amountModule() {
    var amount = root.RotorAmount;
    if (!amount || typeof amount.formatUnits !== 'function') {
      throw new Error('The amount module is missing. Load amount.js before exchange-core.js.');
    }
    return amount;
  }

  function formatAmount(atomic, decimals, symbol) {
    return amountModule().formatUnits(BigInt(atomic), decimals) + ' ' + symbol;
  }

  function feeText(fees) {
    var parts = [];
    if (fees.network) parts.push(fees.network);
    if (fees.provider) parts.push('provider ' + fees.provider);
    if (fees.ours) parts.push('ours ' + fees.ours);
    return parts.length ? parts.join(' · ') : 'none';
  }

  /* Rows for the page's definition list. Values are display strings; the
   * atomic amounts stay in the quote for any future signing step. */
  function formatQuoteRows(quote) {
    if (!isObject(quote) || !isObject(quote.from) || !isObject(quote.to)) {
      throw new Error('The quote is malformed.');
    }
    var fromAsset = quote.from.asset;
    var toAsset = quote.to.asset;
    return [
      { id: 'route', label: 'Route', value: quote.route.path.join(' → ') },
      {
        id: 'send',
        label: 'You send',
        value: formatAmount(quote.from.amount, fromAsset.decimals, fromAsset.symbol)
      },
      {
        id: 'expected',
        label: 'Expected',
        value: formatAmount(quote.to.expected, toAsset.decimals, toAsset.symbol)
      },
      {
        id: 'minimum',
        label: 'Minimum received',
        value: formatAmount(quote.to.minimum, toAsset.decimals, toAsset.symbol)
      },
      { id: 'provider', label: 'Provider', value: quote.route.provider || 'Router' },
      { id: 'fees', label: 'Fees', value: feeText(quote.fees) }
    ];
  }

  return {
    DEFAULT_TTL_MS: DEFAULT_TTL_MS,
    DEFAULT_SLIPPAGE: DEFAULT_SLIPPAGE,
    MAX_SLIPPAGE_BPS: MAX_SLIPPAGE_BPS,
    EXCHANGE_ASSETS: EXCHANGE_ASSETS,
    CROSS_CHAIN_ASSETS: CROSS_CHAIN_ASSETS,
    buildCatalog: buildCatalog,
    catalog: catalog,
    assetKey: assetKey,
    findAsset: findAsset,
    checkPair: checkPair,
    sameUnderlying: sameUnderlying,
    routePath: routePath,
    minimumOut: minimumOut,
    parseSlippage: parseSlippage,
    makeQuote: makeQuote,
    quoteExpired: quoteExpired,
    remainingMs: remainingMs,
    formatAmount: formatAmount,
    formatQuoteRows: formatQuoteRows,
    errorText: errorText
  };
});
