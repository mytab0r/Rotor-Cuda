/* /exchange: read-only same-chain quote page.
 *
 * The page owns the DOM and the provider choice only through the two adapters;
 * the catalog, pair legality, quote object and rendering rows come from
 * exchange-core.js. No key field exists here and nothing is signed.
 *
 * Provider URLs never appear in this file: the adapters read them from the
 * generated SSOT globals. Load order in exchange.html:
 *   chains.generated.js, amount.js (injected by the coordinator)
 *   wallet-swap.js, key-tools.js, exchange-core.js,
 *   exchange-quote-tron.js, exchange-quote-evm.js, exchange.js */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(root);
  else root.RotorExchangePage = factory(root);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (root) {
  'use strict';

  function errorText(err) {
    return err && err.message ? err.message : String(err);
  }

  function providerLabel(asset) {
    return asset.family === 'tron' ? 'SunSwap V2' : asset.chainName + ' V2 router';
  }

  /* Symbol per router address so the route reads "TRX → WTRX → USDT". The
   * middle hop is the chain's wrapped native contract and has no catalog entry
   * on EVM. */
  function labelsFor(addresses, from, to) {
    return addresses.map(function (address, index) {
      if (index === 0) return from.symbol;
      if (index === addresses.length - 1) return to.symbol;
      if (!from.wrappedSymbol) {
        throw new Error('The SSOT has no symbol for the wrapped contract on ' + from.chainName + '.');
      }
      return from.wrappedSymbol;
    });
  }

  function start(options) {
    if (typeof document === 'undefined') return { assets: [] };
    var opts = options || {};
    var core = root.RotorExchange;
    var amount = root.RotorAmount;
    var tron = root.RotorExchangeQuoteTron;
    var evm = root.RotorExchangeQuoteEvm;
    if (!core || !amount || !tron || !evm) {
      throw new Error('The exchange modules did not load; reload the page.');
    }

    var fromSelect = document.getElementById('exchange-from');
    var toSelect = document.getElementById('exchange-to');
    var amountInput = document.getElementById('exchange-amount');
    var slippageInput = document.getElementById('exchange-slippage');
    var form = document.getElementById('exchange-form');
    var flip = document.getElementById('exchange-flip');
    var quoteButton = document.getElementById('exchange-quote');
    var refreshButton = document.getElementById('exchange-refresh');
    var resultBox = document.getElementById('exchange-result');
    var resultTitle = document.getElementById('exchange-result-title');
    var rowsBox = document.getElementById('exchange-rows');
    var countdown = document.getElementById('exchange-countdown');
    var expired = document.getElementById('exchange-expired');
    var errorBox = document.getElementById('exchange-error');
    var status = document.getElementById('exchange-status');

    var assets = core.catalog();
    var byId = {};
    assets.forEach(function (asset) { byId[asset.id] = asset; });
    var state = { quote: null, timer: null, busy: false };

    function setError(message) {
      errorBox.textContent = message || '';
      errorBox.hidden = !message;
    }

    function setStatus(message) {
      status.textContent = message || '';
    }

    function fillSelect(select) {
      while (select.firstChild) select.removeChild(select.firstChild);
      var groups = {};
      var order = [];
      assets.forEach(function (asset) {
        if (!groups[asset.chain]) {
          groups[asset.chain] = [];
          order.push(asset.chain);
        }
        groups[asset.chain].push(asset);
      });
      order.forEach(function (slug) {
        var list = groups[slug];
        var group = document.createElement('optgroup');
        group.label = list[0].chainName;
        list.forEach(function (asset) {
          var option = document.createElement('option');
          option.value = asset.id;
          option.textContent = asset.symbol + (asset.native ? ' (native)' : '');
          group.appendChild(option);
        });
        select.appendChild(group);
      });
    }

    function firstRoutable() {
      for (var index = 0; index < assets.length; index += 1) {
        if (assets[index].routable) return assets[index];
      }
      return null;
    }

    function firstOtherOnChain(chain, symbol) {
      for (var index = 0; index < assets.length; index += 1) {
        if (assets[index].chain === chain && assets[index].routable &&
            assets[index].symbol !== symbol) return assets[index];
      }
      return null;
    }

    function current() {
      return {
        from: byId[fromSelect.value] || null,
        to: byId[toSelect.value] || null
      };
    }

    function stopTimer() {
      if (state.timer !== null) {
        clearInterval(state.timer);
        state.timer = null;
      }
    }

    function onExpired() {
      expired.hidden = false;
      countdown.textContent = 'expired';
      setStatus('Quote expired — refresh it before using the minimum.');
    }

    function tick() {
      if (!state.quote) return;
      var left = core.remainingMs(state.quote, Date.now());
      if (left <= 0) {
        stopTimer();
        onExpired();
        return;
      }
      countdown.textContent = Math.ceil(left / 1000) + 's';
    }

    function renderRows(quote) {
      while (rowsBox.firstChild) rowsBox.removeChild(rowsBox.firstChild);
      core.formatQuoteRows(quote).forEach(function (row) {
        var wrap = document.createElement('div');
        wrap.className = 'key-form-row';
        var dt = document.createElement('dt');
        dt.textContent = row.label;
        var dd = document.createElement('dd');
        dd.textContent = row.value;
        dd.dataset.row = row.id;
        wrap.appendChild(dt);
        wrap.appendChild(dd);
        rowsBox.appendChild(wrap);
      });
    }

    /* The one place the page reaches a router: it picks the adapter by chain
     * family and hands the answer to the shared quote builder. */
    function fetchExpected(from, to, amountIn, path) {
      var adapter = from.family === 'tron' ? tron.quoteTron : evm.quoteEvm;
      return adapter({ chain: from.chain, amountIn: amountIn, path: path })
        .then(function (result) {
          return { result: result, adapter: adapter };
        });
    }

    async function quote() {
      if (state.busy) return;
      setError('');
      expired.hidden = true;
      var pair = current();
      if (!pair.from || !pair.to) {
        setError('Choose both assets.');
        return;
      }
      var legality = core.checkPair(pair.from, pair.to);
      if (!legality.legal) {
        setError(legality.reason);
        resultBox.hidden = true;
        state.quote = null;
        stopTimer();
        return;
      }
      var slippageBps;
      try {
        slippageBps = core.parseSlippage(slippageInput.value);
        slippageInput.removeAttribute('aria-invalid');
      } catch (err) {
        slippageInput.setAttribute('aria-invalid', 'true');
        setError(errorText(err));
        return;
      }
      var amountIn;
      try {
        amountIn = amount.parseUnits(amountInput.value, pair.from.decimals);
        amountInput.removeAttribute('aria-invalid');
      } catch (err) {
        amountInput.setAttribute('aria-invalid', 'true');
        setError('Enter the amount as a plain decimal with at most ' +
          pair.from.decimals + ' decimal places.');
        return;
      }
      if (amountIn <= 0n) {
        amountInput.setAttribute('aria-invalid', 'true');
        setError('The amount must be greater than zero.');
        return;
      }
      var path;
      try {
        path = core.routePath(pair.from, pair.to);
      } catch (err) {
        setError(errorText(err));
        return;
      }
      state.busy = true;
      quoteButton.disabled = true;
      refreshButton.disabled = true;
      setStatus('Quoting through the chain router…');
      stopTimer();
      try {
        var fetched = await fetchExpected(pair.from, pair.to, amountIn, path);
        var result = fetched.result;
        var fees = {
          network: 'charged by the chain in ' +
            (pair.from.native ? pair.from.symbol : pair.from.chainName + ' native coin'),
          provider: '0',
          ours: '0'
        };
        var built = core.makeQuote({
          from: { asset: pair.from, amount: amountIn },
          to: { asset: pair.to },
          path: labelsFor(path, pair.from, pair.to),
          expected: result.expected,
          slippageBps: slippageBps,
          ttlMs: core.DEFAULT_TTL_MS,
          route: { kind: 'same-chain', provider: providerLabel(pair.from) },
          fees: fees
        });
        state.quote = built;
        renderRows(built);
        resultBox.hidden = false;
        expired.hidden = true;
        countdown.textContent = Math.ceil(built.ttlMs / 1000) + 's';
        setStatus('Quote locked for ' + Math.ceil(built.ttlMs / 1000) +
          ' seconds via ' + result.provider.label + '.');
        if (resultTitle && typeof resultTitle.focus === 'function') resultTitle.focus();
        state.timer = setInterval(tick, 250);
        tick();
      } catch (err) {
        state.quote = null;
        resultBox.hidden = true;
        stopTimer();
        setStatus('');
        setError('No quote: ' + errorText(err));
      } finally {
        state.busy = false;
        quoteButton.disabled = false;
        refreshButton.disabled = false;
      }
    }

    fillSelect(fromSelect);
    fillSelect(toSelect);
    var seed = firstRoutable();
    if (seed) {
      fromSelect.value = seed.id;
      var counterpart = firstOtherOnChain(seed.chain, seed.symbol);
      if (counterpart) toSelect.value = counterpart.id;
    }

    fromSelect.addEventListener('change', function () {
      var from = byId[fromSelect.value];
      var to = byId[toSelect.value];
      if (from && to && (to.chain !== from.chain || !to.routable)) {
        var next = firstOtherOnChain(from.chain, from.symbol);
        if (next) toSelect.value = next.id;
      }
    });

    flip.addEventListener('click', function () {
      var fromValue = fromSelect.value;
      fromSelect.value = toSelect.value;
      toSelect.value = fromValue;
    });

    form.addEventListener('submit', function (event) {
      event.preventDefault();
      quote();
    });
    refreshButton.addEventListener('click', quote);

    if (opts.initialSlippage) slippageInput.value = opts.initialSlippage;
    else slippageInput.value = core.DEFAULT_SLIPPAGE;

    return {
      assets: assets,
      quote: quote,
      current: current,
      options: { fillSelect: fillSelect }
    };
  }

  var api = { start: start, labelsFor: labelsFor };
  if (typeof document !== 'undefined' && root.RotorExchange && root.RotorAmount) {
    var page = start();
    api.page = page;
  }
  return api;
});
