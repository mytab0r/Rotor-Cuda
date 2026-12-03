/* /exchange: same-chain quote, approve and swap, reviewed and signed locally.
 *
 * The page owns the DOM; the catalog, pair legality, quote object and
 * rendering rows come from exchange-core.js, the calldata and the pinned
 * minimum from exchange-exec.js. Signing reuses the wallet kernels:
 * RotorEvmSend (prepareSwap/confirmTransaction, wasm evm_sign_tx) on EVM
 * chains and the wasm tron_unsigned_tx / tron_sign_tx pair on TRON — the same
 * machinery the send page and the wallet's swap card use.
 *
 * The key is pasted, kept in this tab's memory, cleared after signing and
 * never enters any request; only the signed transaction is broadcast to the
 * SSOT-declared provider.
 *
 * Provider URLs never appear in this file: the adapters read them from the
 * generated SSOT globals. Load order in exchange.html:
 *   chains.generated.js, amount.js (injected by the coordinator)
 *   wallet-swap.js, key-tools.js, exchange-core.js,
 *   exchange-quote-tron.js, exchange-quote-evm.js,
 *   wallet-evm.js, exchange-exec.js, exchange.js */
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

  /* The swap deadline margin (the chain-level validity of the signed call).
   * It must stay ahead of the quote TTL: a signed call that outlives its
   * quote would carry a stale minimum. */
  var SWAP_DEADLINE_TTL_MS = 20 * 60 * 1000;
  var SWAP_FEE_LIMIT_SUN = '30000000';
  var SWAP_APPROVE_FEE_LIMIT_SUN = '10000000';
  var SWAP_APPROVE_WAIT_MS = 90000;
  var SWAP_APPROVE_POLL_MS = 3000;

  /* EIP-1559 fee floors for the exchange signing path: the wallet's own
   * defaults (1 gwei priority, baseFee*2+priority max). The gas limit comes
   * from the node estimate with the same 20% buffer the send flow uses. */
  var EVM_PRIORITY_FEE_WEI = 10n ** 9n;

  function gasBuffered(estimate) {
    return (estimate * 120n + 99n) / 100n;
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
    var reviewBox = document.getElementById('exchange-review');
    var reviewRows = document.getElementById('exchange-review-rows');
    var reviewCalldata = document.getElementById('exchange-review-calldata');
    var reviewCancel = document.getElementById('exchange-review-cancel');
    var reviewError = document.getElementById('exchange-review-error');
    var signCard = document.getElementById('exchange-sign-card');
    var signForm = document.getElementById('exchange-sign-form');
    var signButton = document.getElementById('exchange-sign');
    var keyInput = document.getElementById('exchange-key');
    var keyLabel = document.getElementById('exchange-key-label');
    var addressLine = document.getElementById('exchange-address');
    var signError = document.getElementById('exchange-sign-error');
    var signStatus = document.getElementById('exchange-sign-status');

    var assets = core.catalog();
    var byId = {};
    assets.forEach(function (asset) { byId[asset.id] = asset; });
    var state = { quote: null, timer: null, busy: false, plan: null, review: null, keyHex: null, address: '' };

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

    /* ------------------------------------------------- execution (§2) */

    var execMod = root.RotorExchangeExec;
    var evmSend = root.RotorEvmSend;

    function setReviewError(message) {
      if (!reviewError) return;
      reviewError.textContent = message || '';
      reviewError.hidden = !message;
    }

    function setSignError(message) {
      if (!signError) return;
      signError.textContent = message || '';
      signError.hidden = !message;
    }

    function keyLooksComplete(value) {
      var text = typeof value === 'string' ? value.trim() : '';
      return /^(?:0x)?[0-9a-fA-F]{64}$/.test(text) ||
        (text.length >= 50 && text.length <= 53 && /^[1-9A-HJ-NP-Za-km-z]+$/.test(text));
    }

    function bytesToHex(bytes) {
      var hex = '';
      for (var i = 0; i < bytes.length; i += 1) {
        hex += (bytes[i] < 16 ? '0' : '') + bytes[i].toString(16);
      }
      return hex;
    }

    /* Parse the pasted secret into a 32-byte key for the sell chain, through
     * the same rules the send page uses: 64-hex first, then a Bitcoin WIF as
     * a plain 32-byte key container (its network byte does not select a
     * chain). The bytes exist only in this tab. */
    async function parseKey(text, family) {
      var value = typeof text === 'string' ? text.trim() : '';
      if (!value) throw new Error('Paste the private key for the sell network.');
      var hex = /^(?:0x)?([0-9a-fA-F]{64})$/.exec(value);
      if (hex) {
        var keyHex = hex[1].toLowerCase();
        return { keyHex: keyHex, keyBytes: hexToBytes(keyHex) };
      }
      if (family !== 'evm' && family !== 'tron') {
        throw new Error('This chain signs with a 64-hex private key.');
      }
      if (text.length >= 50 && text.length <= 53 && /^[1-9A-HJ-NP-Za-km-z]+$/.test(text)) {
        var decoded = base58Decode(value);
        if (decoded.length === 37 || decoded.length === 38) {
          return { keyHex: bytesToHex(decoded.slice(1, 33)), keyBytes: decoded.slice(1, 33) };
        }
      }
      throw new Error('Use a 64-hex private key or a WIF (it is read as its 32-byte key).');
    }

    function hexToBytes(hex) {
      var clean = hex.replace(/^0x/i, '');
      var out = new Uint8Array(clean.length / 2);
      for (var i = 0; i < out.length; i += 1) {
        out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
      }
      return out;
    }

    var BASE58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

    function base58Decode(text) {
      var value = 0n;
      for (var i = 0; i < text.length; i += 1) {
        var index = BASE58.indexOf(text.charAt(i));
        if (index < 0) throw new Error('invalid base58 character');
        value = value * 58n + BigInt(index);
      }
      var leading = 0;
      while (leading < text.length && text.charAt(leading) === '1') leading += 1;
      var hex = value === 0n ? '' : value.toString(16);
      if (hex.length % 2) hex = '0' + hex;
      var body = hex ? hexToBytes(hex) : new Uint8Array(0);
      var out = new Uint8Array(leading + body.length);
      out.set(body, leading);
      return out;
    }

    function wipeKey() {
      if (state.keyBytes) state.keyBytes.fill(0);
      state.keyBytes = null;
      state.keyHex = null;
      if (keyInput) keyInput.value = '';
      if (signButton) signButton.disabled = !state.review;
    }

    /* The wasm core is a page-level dependency on both families: EVM signs
     * through evm_sign_tx, TRON through tron_sign_tx. */
    var WASM_URL = root.RotorAssets && typeof root.RotorAssets.url === 'function'
      ? root.RotorAssets.url('/rotor_wasm.wasm')
      : '/rotor_wasm.wasm';
    var wasmPromise = null;

    function loadWasm() {
      if (state.wasm) return Promise.resolve(state.wasm);
      if (!wasmPromise) {
        wasmPromise = fetch(WASM_URL).then(function (response) {
          if (!response.ok) throw new Error('Cannot load the local signing core (HTTP ' +
            response.status + ').');
          return WebAssembly.instantiateStreaming(response, {}).catch(function () {
            return fetch(WASM_URL).then(function (again) {
              return again.arrayBuffer().then(function (buffer) {
                return WebAssembly.instantiate(buffer, {});
              });
            });
          });
        }).then(function (module) {
          var wasm = module.instance ? module.instance.exports : module.exports;
          ['alloc', 'dealloc', 'evm_sign_tx', 'tron_sign_tx', 'tron_unsigned_tx',
            'result_ptr', 'result_len', 'error_ptr', 'error_len', 'clear_result'
          ].forEach(function (name) {
            if (typeof wasm[name] !== 'function') {
              throw new Error('The local signing core has no "' + name + '" export.');
            }
          });
          if (!wasm.memory) throw new Error('The local signing core does not export memory.');
          state.wasm = wasm;
          return wasm;
        });
        wasmPromise.catch(function () { wasmPromise = null; });
      }
      return wasmPromise;
    }

    function callWasmString(wasm, name, request) {
      var bytes = new TextEncoder().encode(request);
      var pointer = wasm.alloc(bytes.length) >>> 0;
      if (!pointer) throw new Error('WASM memory exhausted.');
      try {
        new Uint8Array(wasm.memory.buffer, pointer, bytes.length).set(bytes);
        var status = wasm[name](pointer, bytes.length) >>> 0;
        if (status !== 0) {
          var detail = new TextDecoder('utf-8').decode(new Uint8Array(
            wasm.memory.buffer, wasm.error_ptr() >>> 0, wasm.error_len() >>> 0));
          throw new Error('The local core rejected the transaction' +
            (detail ? ': ' + detail : ' (status ' + status + ')'));
        }
        return new TextDecoder('utf-8').decode(new Uint8Array(
          wasm.memory.buffer, wasm.result_ptr() >>> 0, wasm.result_len() >>> 0));
      } finally {
        new Uint8Array(wasm.memory.buffer, pointer, bytes.length).fill(0);
        bytes.fill(0);
        wasm.dealloc(pointer, bytes.length);
        if (typeof wasm.clear_result === 'function') wasm.clear_result();
      }
    }

    /* Derive the signer address locally through the wasm core's report. */
    function deriveAddress(wasm, keyBytes, family) {
      var bytes = new Uint8Array(keyBytes);
      var pointer = wasm.alloc(bytes.length) >>> 0;
      if (!pointer) throw new Error('WASM memory exhausted.');
      try {
        new Uint8Array(wasm.memory.buffer, pointer, bytes.length).set(bytes);
        var status = wasm.derive_report(pointer, bytes.length, 0) >>> 0;
        if (status !== 0) {
          throw new Error('The local core could not derive the address (status ' + status + ').');
        }
        var text = new TextDecoder('utf-8').decode(new Uint8Array(
          wasm.memory.buffer, wasm.result_ptr() >>> 0, wasm.result_len() >>> 0));
        var report = JSON.parse(text);
        var wanted = family === 'tron' ? 'tron' : 'evm';
        var rows = Array.isArray(report.addresses) ? report.addresses : [];
        for (var i = 0; i < rows.length; i += 1) {
          if (rows[i] && rows[i].id === wanted && rows[i].address) return rows[i].address;
        }
        throw new Error('The local core returned no "' + wanted + '" address.');
      } finally {
        wasm.dealloc(pointer, bytes.length);
      }
    }

    /* The RPC fetch for the EVM kernel: one of the SSOT-declared providers
     * for the quote's chain, never a page-local host. */
    function evmProviders(chainSlug) {
      var providers = root.RotorProviders;
      var list = providers && providers.byChain ? providers.byChain[chainSlug] : null;
      if (!Array.isArray(list) || !list.length) {
        throw new Error('The SSOT has no RPC provider for ' + chainSlug + '.');
      }
      return list.map(function (provider) { return provider.url; });
    }

    function rpcFetchJson(url, options) {
      return fetch(url, options).then(function (response) {
        return response.text().then(function (text) {
          if (!response.ok) throw new Error('The RPC answered HTTP ' + response.status + '.');
          try {
            return JSON.parse(text);
          } catch (err) {
            throw new Error('The RPC returned non-JSON data.');
          }
        });
      });
    }

    /* The provider for triggerconstantcontract reads (allowance) on TRON:
     * the first SSOT-declared host for the chain. */
    function tronProviderUrl(chainSlug) {
      var providers = root.RotorProviders;
      var list = providers && providers.byChain ? providers.byChain[chainSlug] : null;
      if (!Array.isArray(list) || !list.length) {
        throw new Error('The SSOT has no TRON provider for ' + chainSlug + '.');
      }
      return list[0].url.replace(/\/+$/, '');
    }

    async function readTronAllowance(owner, token, router, chainSlug) {
      var tools = root.RotorKeyTools;
      var body = {
        owner_address: tools.tronHexAddress(owner),
        contract_address: tools.tronHexAddress(token),
        function_selector: 'allowance(address,address)',
        parameter: tools.tronHexAddress(owner).slice(2).padStart(64, '0') +
          tools.tronHexAddress(router).slice(2).padStart(64, '0'),
        visible: false
      };
      var response = await fetch(tronProviderUrl(chainSlug) + '/wallet/triggerconstantcontract', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify(body)
      });
      if (!response.ok) throw new Error('The allowance read answered HTTP ' + response.status + '.');
      var payload = await response.json();
      if (payload && payload.result && payload.result.result === false) {
        throw new Error('The allowance read reverted on chain.');
      }
      var results = payload && payload.constant_result;
      if (!Array.isArray(results) || !results[0]) {
        throw new Error('The allowance read returned no data.');
      }
      return BigInt('0x' + String(results[0]).replace(/^0x/i, '').slice(0, 64));
    }

    /* The review: fresh quote → plan (approve? + swap) → exact calldata and
     * pinned minimum on screen. Nothing is signed here. */
    async function prepareReview() {
      if (state.busy) return;
      setError('');
      setReviewError('');
      var quote = state.quote;
      if (!quote) {
        setError('Get a quote first.');
        return;
      }
      var from = quote.from.asset;
      state.busy = true;
      quoteButton.disabled = true;
      refreshButton.disabled = true;
      setStatus('Building the approve/swap steps from the quote…');
      try {
        var path = core.routePath(from, quote.to.asset);
        var allowance = null;
        if (!from.native) {
          if (from.family === 'tron') {
            allowance = await readTronAllowance(state.address, from.address, from.router,
              from.chain);
          } else {
            var network = evmSend.networkBySlug(from.chain);
            allowance = await evmSend.readAllowance(rpcFetchJson,
              evmProviders(from.chain)[0], from.address, state.address, from.router);
            void network;
          }
        }
        var plan = execMod.buildPlan({
          quote: quote,
          path: path,
          recipient: state.address,
          allowance: allowance,
          now: Date.now(),
          deadlineTtlMs: SWAP_DEADLINE_TTL_MS
        });
        state.plan = plan;
        renderReview(plan, quote);
      } catch (err) {
        state.plan = null;
        if (reviewBox) reviewBox.hidden = true;
        if (signCard) signCard.hidden = true;
        setReviewError(errorText(err));
      } finally {
        state.busy = false;
        quoteButton.disabled = false;
        refreshButton.disabled = false;
      }
    }

    function reviewRow(label, value, asCode) {
      var wrap = document.createElement('div');
      wrap.className = 'key-form-row';
      var dt = document.createElement('dt');
      dt.textContent = label;
      var dd = document.createElement('dd');
      if (asCode) {
        var code = document.createElement('code');
        code.className = 'mono detail-value';
        code.textContent = value;
        dd.appendChild(code);
      } else {
        dd.textContent = value;
      }
      wrap.appendChild(dt);
      wrap.appendChild(dd);
      reviewRows.appendChild(wrap);
    }

    function renderReview(plan, quote) {
      reviewRows.textContent = '';
      var from = quote.from.asset;
      var to = quote.to.asset;
      reviewRow('Network', from.chainName);
      reviewRow('From', core.formatAmount(quote.from.amount, from.decimals, from.symbol));
      reviewRow('Receive (quoted)',
        core.formatAmount(quote.to.expected, to.decimals, to.symbol));
      reviewRow('Minimum received (pinned)',
        core.formatAmount(quote.to.minimum, to.decimals, to.symbol));
      var stepIndex = 1;
      if (plan.approve) {
        reviewRow(stepIndex + ') Approve', 'approve(' + plan.approve.spender + ', ' +
          plan.approve.amount + ') on ' + plan.approve.token, true);
        stepIndex += 1;
      }
      reviewRow(stepIndex + ') Swap calldata', plan.swap.data, true);
      reviewRow('Router', plan.router, true);
      reviewRow('Deadline', new Date(Number(plan.deadline)).toISOString());
      reviewCalldata.textContent = (plan.approve
        ? 'approve: ' + encodeApproveCalldata(plan.approve) + '\n'
        : '') + 'swap: ' + plan.swap.data;
      reviewBox.hidden = false;
      signCard.hidden = false;
      if (signButton) signButton.disabled = !state.address || !keyLooksComplete(keyInput ? keyInput.value : '');
      setStatus('Review ready. Check the calldata and the pinned minimum, then sign.');
      if (reviewBox && typeof reviewBox.focus === 'function') reviewBox.focus();
    }

    function encodeApproveCalldata(step) {
      return step.family === 'tron'
        ? 'parameter ' + execMod.encodeTronApproveParameter(step.spender, step.amount)
        : execMod.encodeEvmApprove(step.spender, step.amount);
    }

    function cancelReview() {
      state.plan = null;
      if (reviewBox) reviewBox.hidden = true;
      if (signCard) signCard.hidden = true;
      setReviewError('');
      setStatus('Review discarded. Nothing was signed.');
    }

    /* ------------------------------------------------------- signing */

    /* The EVM path: RotorEvmSend.prepareSwap runs the shared kernel (chain
     * id, arm, nonce, fee cap, estimateGas, review) and confirmTransaction
     * pins the reviewed unsigned bytes before signing with evm_sign_tx. */
    async function signEvm(plan, quote) {
      var from = quote.from.asset;
      var network = evmSend.networkBySlug(from.chain);
      if (!network) throw new Error('The sell chain "' + from.chain + '" is not signable here.');
      var approveReview = null;
      if (plan.approve) {
        approveReview = await evmSend.prepareSwap({
          to: plan.approve.token,
          data: execMod.encodeEvmApprove(plan.approve.spender, plan.approve.amount),
          value: '0',
          minimum: '0',
          from: state.address,
          fetchJson: rpcFetchJson,
          providers: evmProviders(from.chain),
          unsigned: function (fields) {
            return loadWasm().then(function (wasm) {
              return callWasmString(wasm, 'evm_unsigned_tx', JSON.stringify(fields));
            });
          },
          expectedChainId: network.chainId,
          mainnetArmed: true,
          chainName: from.chainName
        });
      }
      var swapReview = await evmSend.prepareSwap({
        to: plan.swap.router,
        data: plan.swap.data,
        value: plan.swap.value,
        minimum: plan.swap.amountOutMin,
        from: state.address,
        fetchJson: rpcFetchJson,
        providers: evmProviders(from.chain),
        unsigned: function (fields) {
          return loadWasm().then(function (wasm) {
            return callWasmString(wasm, 'evm_unsigned_tx', JSON.stringify(fields));
          });
        },
        expectedChainId: network.chainId,
        mainnetArmed: true,
        chainName: from.chainName
      });
      var keyHex = state.keyHex;
      var signedParts = [];
      var approveHash = null;
      if (approveReview) {
        var signedApprove = await evmSend.confirmTransaction({
          review: approveReview,
          fetchJson: rpcFetchJson,
          mainnetArmed: true,
          unsigned: function (fields) {
            return loadWasm().then(function (wasm) {
              return callWasmString(wasm, 'evm_unsigned_tx', JSON.stringify(fields));
            });
          },
          sign: function (fields) {
            var request = {};
            Object.keys(fields).forEach(function (key) { request[key] = fields[key]; });
            request.private_key = '0x' + keyHex;
            var text = JSON.stringify(request);
            try {
              return loadWasm().then(function (wasm) {
                return callWasmString(wasm, 'evm_sign_tx', text);
              });
            } finally {
              request = null;
              text = null;
            }
          }
        });
        approveHash = signedApprove.txHash;
        signedParts.push(signedApprove.signedHex);
        if (signStatus) {
          signStatus.textContent = 'Approve broadcast (' + signedApprove.txHash.slice(0, 18) +
            '…); waiting for the receipt before the swap is signed…';
        }
        await waitEvmReceipt(signedApprove.providerUrl, signedApprove.txHash);
      }
      var signedSwap = await evmSend.confirmTransaction({
        review: swapReview,
        fetchJson: rpcFetchJson,
        mainnetArmed: true,
        unsigned: function (fields) {
          return loadWasm().then(function (wasm) {
            return callWasmString(wasm, 'evm_unsigned_tx', JSON.stringify(fields));
          });
        },
        sign: function (fields) {
          var request = {};
          Object.keys(fields).forEach(function (key) { request[key] = fields[key]; });
          request.private_key = '0x' + keyHex;
          var text = JSON.stringify(request);
          try {
            return loadWasm().then(function (wasm) {
              return callWasmString(wasm, 'evm_sign_tx', text);
            });
          } finally {
            request = null;
            text = null;
          }
        }
      });
      signedParts.push(signedSwap.signedHex);
      return {
        family: 'evm',
        txHash: signedSwap.txHash,
        approveHash: approveHash,
        explorerUrl: signedSwap.explorerUrl,
        chainName: from.chainName,
        signedHex: signedParts.join('\n')
      };
    }

    async function waitEvmReceipt(providerUrl, txHash) {
      var deadline = Date.now() + SWAP_APPROVE_WAIT_MS;
      while (Date.now() < deadline) {
        var response = await rpcFetchJson(providerUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'eth_getTransactionReceipt',
            params: [txHash]
          })
        });
        var receipt = response && response.result;
        if (receipt) {
          if (receipt.status === '0x0' || receipt.status === '0x1' && false) {
            // fallthrough below
          }
          if (String(receipt.status || '').toLowerCase() === '0x0') {
            throw new Error('The approve transaction reverted on chain; the swap was not signed.');
          }
          if (receipt.blockNumber) return;
        }
        await new Promise(function (resolve) { setTimeout(resolve, SWAP_APPROVE_POLL_MS); });
      }
      throw new Error('The approve transaction was not confirmed within ' +
        Math.round(SWAP_APPROVE_WAIT_MS / 1000) + 's; the swap was not signed. ' +
        'Check it in the explorer.');
    }

    /* The TRON path: the same wasm encoder/signer the wallet's swap card
     * drives, with the reviewed ref block rebuilt after the approve. */
    async function signTron(plan, quote) {
      var from = quote.from.asset;
      var providerUrl = tronProviderUrl(from.chain);
      var block = await fetchTronBlock(providerUrl);
      var common = {
        owner_address: state.address,
        ref_block_bytes: block.ref_block_bytes,
        ref_block_hash: block.ref_block_hash,
        expiration: block.expiration,
        timestamp: block.timestamp
      };
      var wasm = await loadWasm();
      var approveTx = null;
      var approveRequest = null;
      if (plan.approve) {
        approveRequest = {
          kind: 'approve',
          owner_address: state.address,
          token_contract_address: plan.approve.token,
          spender_address: plan.approve.spender,
          amount: plan.approve.amount,
          ref_block_bytes: common.ref_block_bytes,
          ref_block_hash: common.ref_block_hash,
          expiration: common.expiration,
          timestamp: common.timestamp,
          fee_limit: SWAP_APPROVE_FEE_LIMIT_SUN
        };
        approveTx = parseTronTx(callWasmString(wasm, 'tron_unsigned_tx',
          JSON.stringify(approveRequest)));
      }
      var swapRequest = {
        kind: 'swap',
        owner_address: state.address,
        to_address: state.address,
        token_contract_address: from.native ? '' : from.address,
        router_address: plan.swap.router,
        path: plan.swap.path.join(','),
        amount_in: plan.swap.amountIn,
        amount_out_min: plan.swap.amountOutMin,
        deadline: plan.swap.deadline,
        ref_block_bytes: common.ref_block_bytes,
        ref_block_hash: common.ref_block_hash,
        expiration: common.expiration,
        timestamp: common.timestamp,
        fee_limit: SWAP_FEE_LIMIT_SUN
      };
      var swapTx = parseTronTx(callWasmString(wasm, 'tron_unsigned_tx',
        JSON.stringify(swapRequest)));
      var keyHex = state.keyHex;
      var signedParts = [];
      var approveHash = null;
      if (approveTx) {
        var signedApprove = parseTronTx(signTronRequest(approveRequest, keyHex, wasm));
        if (signedApprove.raw_data_hex !== approveTx.raw_data_hex) {
          throw new Error('The signed approve bytes do not match the reviewed bytes; refusing.');
        }
        await broadcastTron(providerUrl, signedApprove);
        approveHash = signedApprove.txID;
        signedParts.push(JSON.stringify(signedApprove));
        if (signStatus) {
          signStatus.textContent = 'Approve broadcast (' + signedApprove.txID.slice(0, 18) +
            '…); waiting for the receipt before the swap is signed…';
        }
        await waitTronReceipt(providerUrl, signedApprove.txID);
        var fresh = await fetchTronBlock(providerUrl);
        if (Number(fresh.timestamp) < Number(block.timestamp)) {
          throw new Error('The fresh block is older than the reviewed block; refusing to rebuild.');
        }
        swapRequest.ref_block_bytes = fresh.ref_block_bytes;
        swapRequest.ref_block_hash = fresh.ref_block_hash;
        swapRequest.expiration = fresh.expiration;
        swapRequest.timestamp = fresh.timestamp;
        swapTx = parseTronTx(callWasmString(wasm, 'tron_unsigned_tx',
          JSON.stringify(swapRequest)));
      }
      var signedSwap = parseTronTx(signTronRequest(swapRequest, keyHex, wasm));
      if (signedSwap.raw_data_hex !== swapTx.raw_data_hex) {
        throw new Error('The signed swap bytes do not match the reviewed bytes; refusing.');
      }
      await broadcastTron(providerUrl, signedSwap);
      signedParts.push(JSON.stringify(signedSwap));
      return {
        family: 'tron',
        txHash: signedSwap.txID,
        approveHash: approveHash,
        explorerUrl: from.explorerTxPrefix ? from.explorerTxPrefix + signedSwap.txID : null,
        chainName: from.chainName,
        signedHex: signedParts.join('\n')
      };
    }

    function signTronRequest(request, keyHex, wasm) {
      var full = {};
      Object.keys(request).forEach(function (key) { full[key] = request[key]; });
      full.private_key = '0x' + keyHex;
      var text = JSON.stringify(full);
      try {
        return callWasmString(wasm, 'tron_sign_tx', text);
      } finally {
        full = null;
        text = null;
      }
    }

    function parseTronTx(text) {
      var tx = JSON.parse(text);
      if (!tx || typeof tx.txID !== 'string' || typeof tx.raw_data_hex !== 'string' ||
          typeof tx.signature !== 'string' && !(Array.isArray(tx.signature))) {
        throw new Error('The local core returned an unexpected TRON transaction.');
      }
      return tx;
    }

    async function fetchTronBlock(providerUrl) {
      var response = await fetch(providerUrl + '/wallet/getnowblock', {
        headers: { Accept: 'application/json' }
      });
      if (!response.ok) throw new Error('The block read answered HTTP ' + response.status + '.');
      var block = await response.json();
      var blockId = block && block.blockID;
      var header = block && block.block_header && block.block_header.raw_data;
      if (typeof blockId !== 'string' || !/^[0-9a-fA-F]{64}$/.test(blockId) ||
          typeof header.timestamp !== 'number' || !Number.isSafeInteger(header.timestamp)) {
        throw new Error('The TRON block reference is incomplete.');
      }
      var id = blockId.toLowerCase();
      return {
        blockID: id,
        ref_block_bytes: id.slice(12, 16),
        ref_block_hash: id.slice(16, 32),
        timestamp: String(header.timestamp),
        expiration: String(BigInt(header.timestamp) + 90000n)
      };
    }

    async function broadcastTron(providerUrl, signed) {
      var response = await fetch(providerUrl + '/wallet/broadcasttransaction', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({
          txID: signed.txID,
          raw_data: signed.raw_data,
          raw_data_hex: signed.raw_data_hex,
          signature: [signed.signature]
        })
      });
      if (!response.ok) {
        throw new Error('The broadcast answered HTTP ' + response.status + '.');
      }
      var payload = await response.json();
      if (!payload || payload.result !== true) {
        throw new Error('The provider rejected the transaction' +
          (payload && payload.message ? ': ' + payload.message : '.') +
          (payload && payload.code ? ' (' + payload.code + ')' : ''));
      }
    }

    async function waitTronReceipt(providerUrl, txID) {
      var deadline = Date.now() + SWAP_APPROVE_WAIT_MS;
      while (Date.now() < deadline) {
        var info = await fetch(providerUrl + '/wallet/gettransactioninfobyid', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({ value: txID })
        }).then(function (response) { return response.json(); });
        var reported = info && (info.Error || info.error);
        if (reported) throw new Error('The node reported: ' + reported);
        var receipt = info && info.receipt;
        if (receipt && receipt.result && receipt.result !== 'SUCCESS') {
          throw new Error('The approve transaction failed on chain (' + receipt.result +
            '); the swap was not signed.');
        }
        if (info && (Number(info.blockNumber) > 0 || Number(info.blockTimeStamp) > 0)) return;
        await new Promise(function (resolve) { setTimeout(resolve, SWAP_APPROVE_POLL_MS); });
      }
      throw new Error('The approve transaction was not confirmed within ' +
        Math.round(SWAP_APPROVE_WAIT_MS / 1000) + 's; the swap was not signed.');
    }

    async function signAndBroadcast() {
      if (state.busy || !state.plan) return;
      setSignError('');
      setStatus('');
      var quote = state.quote;
      if (!quote) {
        setSignError('Get a quote first.');
        return;
      }
      try {
        execMod.assertQuoteFresh(quote, Date.now());
      } catch (err) {
        setSignError(errorText(err));
        return;
      }
      var family = state.plan.family;
      state.busy = true;
      signButton.disabled = true;
      if (signStatus) signStatus.textContent = 'Signing locally…';
      try {
        var result = family === 'tron'
          ? await signTron(state.plan, quote)
          : await signEvm(state.plan, quote);
        wipeKey();
        if (signStatus) {
          signStatus.textContent = 'Signed locally and broadcast. The key was cleared.';
        }
        renderSignResult(result);
      } catch (err) {
        setSignError(errorText(err));
        if (signStatus) signStatus.textContent = '';
      } finally {
        state.busy = false;
        if (signButton) signButton.disabled = !state.plan;
      }
    }

    function renderSignResult(result) {
      var rows = [];
      if (result.approveHash) rows.push(['Approve transaction', result.approveHash]);
      rows.push(['Swap transaction', result.txHash]);
      if (result.explorerUrl) {
        rows.push(['Explorer', result.explorerUrl]);
      }
      reviewRows.textContent = '';
      rows.forEach(function (row) { reviewRow(row[0], row[1], true); });
      reviewCalldata.textContent = result.signedHex;
      if (reviewBox) reviewBox.hidden = false;
      if (signCard) signCard.hidden = true;
    }

    async function refreshKeyAddress() {
      var value = keyInput ? keyInput.value : '';
      state.address = '';
      if (addressLine) addressLine.textContent = '—';
      if (signButton) signButton.disabled = true;
      if (!keyLooksComplete(value)) return;
      try {
        var family = state.quote ? state.quote.from.asset.family : 'evm';
        var parsed = await parseKey(value, family);
        state.keyBytes = parsed.keyBytes;
        state.keyHex = parsed.keyHex;
        var wasm = await loadWasm();
        var address = deriveAddress(wasm, parsed.keyBytes, family);
        state.address = address;
        if (addressLine) addressLine.textContent = address;
        if (signButton) signButton.disabled = !state.plan;
      } catch (err) {
        if (signStatus) signStatus.textContent = '';
        setSignError(errorText(err));
      }
    }

    var addressTimer = null;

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

    if (reviewBox) {
      reviewBox.addEventListener('click', function (event) {
        void event;
      });
    }
    if (reviewCancel) {
      reviewCancel.addEventListener('click', cancelReview);
    }
    if (signForm) {
      signForm.addEventListener('submit', function (event) {
        event.preventDefault();
        signAndBroadcast();
      });
    }
    if (keyInput) {
      keyInput.addEventListener('input', function () {
        if (addressTimer) clearTimeout(addressTimer);
        addressTimer = setTimeout(refreshKeyAddress, 320);
      });
      keyInput.addEventListener('blur', function () {
        if (addressTimer) clearTimeout(addressTimer);
        addressTimer = null;
        refreshKeyAddress();
      });
    }

    /* The quote must be invalidated when the pair or the amount changes: a
     * review built from a replaced quote would pin a stale minimum. */
    function invalidateReview() {
      state.plan = null;
      state.review = null;
      if (reviewBox) reviewBox.hidden = true;
      if (signCard) signCard.hidden = true;
      setReviewError('');
    }
    fromSelect.addEventListener('change', invalidateReview);
    toSelect.addEventListener('change', invalidateReview);
    amountInput.addEventListener('input', invalidateReview);
    slippageInput.addEventListener('input', invalidateReview);
    if (reviewBox) reviewBox.addEventListener('keydown', function (event) {
      if (event.key === 'Escape') cancelReview();
    });

    window.addEventListener('pagehide', function () {
      wipeKey();
      state.plan = null;
    });

    if (opts.initialSlippage) slippageInput.value = opts.initialSlippage;
    else slippageInput.value = core.DEFAULT_SLIPPAGE;

    return {
      assets: assets,
      quote: quote,
      current: current,
      prepareReview: prepareReview,
      signAndBroadcast: signAndBroadcast,
      refreshKeyAddress: refreshKeyAddress,
      cancelReview: cancelReview,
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
