/* Shared public-balance providers for the directory pages.
 *
 * One implementation of the free/keyless provider calls, used by both
 * `browse.js` (the private-key directory) and `mnemonic-seeds.js` (the
 * mnemonic directory) so a chain wired in one page cannot silently stay "—"
 * in the other. Reads `globalThis.RotorProviders` (chains.generated.js) and
 * `globalThis.RotorBalanceCache` at call time; no DOM, no page state, so the
 * Node tests can call `fetchProvider` against a stubbed `fetch`.
 *
 * Every fetcher resolves to `{ values, errors }`: `values[address]` is the
 * page's balance shape and `errors[address]` is an honest error string. A
 * provider failure is never reported as a zero balance.
 */
(function (root, factory) {
  var api = factory(root);
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root && typeof root === 'object') root.RotorBalanceProviders = api;
}(typeof globalThis !== 'undefined' ? globalThis : this, function (root) {
  'use strict';

  var BALANCE_LIMIT = 5;
  /* Above this many addresses the TRON provider uses one batch request
   * instead of one request per address. The coordinator caps a batch at 60. */
  var TRON_BATCH_THRESHOLD = 5;
  var TRON_BATCH_MAX = 60;

  function providers() {
    return root.RotorProviders || null;
  }

  function cacheApi() {
    return root.RotorBalanceCache || null;
  }

  /* The stablecoin list comes from the chain SSOT, never from a page. */
  function tokensForChain(chainSlug) {
    var chains = root.RotorChains;
    var chain = chains && chains.bySlug ? chains.bySlug[chainSlug] : null;
    return chain && Array.isArray(chain.tokens) ? chain.tokens : [];
  }

  function tokenEntry(token) {
    /* `address` lets a consumer bind a read to the exact contract. It is
     * additive: every existing consumer still keys on symbol/decimals. */
    return { symbol: token.symbol, decimals: token.decimals, address: token.address };
  }

  function uniqueAddresses(addresses) {
    var out = [];
    (addresses || []).forEach(function (address) {
      if (!address) return;
      if (out.indexOf(address) < 0) out.push(address);
    });
    return out;
  }

  async function fetchJson(url, options) {
    var response = await fetch(url, options);
    if (!response.ok) {
      var err = new Error('HTTP ' + response.status);
      err.status = response.status;
      throw err;
    }
    return response.json();
  }

  function retryOptions() {
    return { attempts: 2, baseDelay: 500, maxDelay: 4000 };
  }

  function requestJson(url, options) {
    var api = cacheApi();
    if (!api) return fetchJson(url, options);
    return api.withRetry(function () { return fetchJson(url, options); }, retryOptions());
  }

  function errorMessage(err) {
    return err && err.message ? err.message : 'unavailable';
  }

  /* blockchain.info answers one object keyed by the requested address. */
  async function btcProvider(addresses) {
    var values = {};
    var errors = {};
    var unique = uniqueAddresses(addresses);
    if (!unique.length) return { values: values, errors: errors };
    var url = providers().find('bitcoin', 'blockchain-info').url + unique.map(encodeURIComponent).join('|');
    var data = await requestJson(url);
    unique.forEach(function (address) {
      var info = data[address];
      if (!info) {
        errors[address] = 'Balance row missing from the provider.';
        return;
      }
      values[address] = {
        balance: String(info.final_balance || 0),
        received: String(info.total_received || 0),
        tx: Number(info.n_tx || 0)
      };
    });
    return { values: values, errors: errors };
  }

  /* One JSON-RPC batch for the balances and the stablecoin `balanceOf` reads
   * (one eth_call per token per address, so a token read adds no HTTP
   * request), plus a best-effort second batch for the nonces. */
  async function evmProvider(meta, addresses, options) {
    var values = {};
    var errors = {};
    var entry = providers().first(meta.chain);
    if (!entry) throw new Error('No RPC for this chain');
    var rpc = entry.url;
    var unique = uniqueAddresses(addresses);
    if (!unique.length) return { values: values, errors: errors };
    /* A consumer that only reads the native balance (the wallet asset table)
     * opts out: the stablecoin reads must never delay or fail that value. */
    var tokens = options && options.tokens === false ? [] : tokensForChain(meta.chain);
    var codec = cacheApi();
    var payload = unique.map(function (address, index) {
      return { jsonrpc: '2.0', id: index + 1, method: 'eth_getBalance', params: [address, 'latest'] };
    });
    var tokenCalls = [];
    var nextId = unique.length + 1;
    if (codec && typeof codec.evmBalanceOfData === 'function') {
      unique.forEach(function (address) {
        tokens.forEach(function (token) {
          var id = nextId;
          nextId += 1;
          payload.push({
            jsonrpc: '2.0',
            id: id,
            method: 'eth_call',
            params: [{ to: token.address, data: codec.evmBalanceOfData(address) }, 'latest']
          });
          tokenCalls.push({ address: address, token: token, id: id });
        });
      });
    }
    var list = await requestJson(rpc, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    var byId = {};
    (Array.isArray(list) ? list : [list]).forEach(function (item) {
      if (item && item.id !== undefined) byId[item.id] = item;
    });
    unique.forEach(function (address, index) {
      var item = byId[index + 1];
      if (!item || typeof item.result !== 'string') {
        errors[address] = item && item.error && item.error.message
          ? item.error.message
          : 'unexpected response';
        return;
      }
      values[address] = { balance: BigInt(item.result).toString() };
    });
    /* A token read that fails sets that token's error only; the native
     * balance and the other token stay exactly as read. */
    tokenCalls.forEach(function (call) {
      var value = values[call.address];
      if (!value) return;
      var token = tokenEntry(call.token);
      var item = byId[call.id];
      if (!item || item.error || typeof item.result !== 'string') {
        token.error = item && item.error && item.error.message
          ? item.error.message
          : 'unexpected response';
      } else {
        var amount = codec.parseUint256(item.result);
        if (amount === null) token.error = 'unexpected response';
        else token.amount = amount;
      }
      if (!value.tokens) value.tokens = [];
      value.tokens.push(token);
    });
    /* Optional second batch: one eth_getTransactionCount per unique address.
     * It only feeds the "Active" summary counter, so any failure (network,
     * shape, non-string result) is ignored and never fails the balance load.
     * The nonce is not stored as `tx`: the donor does not render per-row tx
     * counts on EVM chains. */
    try {
      var noncePayload = unique.map(function (address, index) {
        return { jsonrpc: '2.0', id: index + 1, method: 'eth_getTransactionCount', params: [address, 'latest'] };
      });
      var nonceList = await requestJson(rpc, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(noncePayload)
      });
      var nonceById = {};
      (Array.isArray(nonceList) ? nonceList : [nonceList]).forEach(function (item) {
        if (item && item.id !== undefined) nonceById[item.id] = item;
      });
      unique.forEach(function (address, index) {
        var item = nonceById[index + 1];
        if (!item || typeof item.result !== 'string' || !values[address]) return;
        if (parseInt(item.result, 16) > 0) values[address].active = true;
      });
    } catch (err) {
      /* best effort: the Active counter simply stays without these marks */
    }
    return { values: values, errors: errors };
  }

  /* One request for every address on the page. Providers are tried in the
   * data order: the official RPC first, a public fallback second. */
  function solanaBatchBody(addresses) {
    return {
      jsonrpc: '2.0',
      id: 1,
      method: 'getMultipleAccounts',
      params: [addresses, { encoding: 'base64', commitment: 'confirmed' }]
    };
  }

  /* Solana token balances are read without an indexer: the associated token
   * account of (owner, mint) is derived locally by the WASM core (`solana_ata`
   * in `key-tools.js`), and one unindexed `getMultipleAccounts` request per
   * 100 accounts returns the raw account bytes. The indexed
   * `getTokenAccountsByOwner` is refused by the public RPCs, so it is never
   * used. */
  var SOLANA_TOKEN_PROGRAM = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
  var SOLANA_ATA_CHUNK = 100;

  var solanaWasmPromise = null;

  function solanaKeyTools() {
    var tools = root.RotorKeyTools;
    if (!tools || typeof tools.loadWasm !== 'function' ||
        typeof tools.upload !== 'function' || typeof tools.wasmText !== 'function') {
      return null;
    }
    return tools;
  }

  function solanaWasm(tools) {
    if (!tools) return Promise.reject(new Error('The Solana account reader did not load (/key-tools.js).'));
    if (!solanaWasmPromise) {
      solanaWasmPromise = Promise.resolve(tools.loadWasm()).catch(function (err) {
        solanaWasmPromise = null;
        throw err;
      });
    }
    return solanaWasmPromise;
  }

  /* `solana_ata` replies with a freshly allocated JSON blob packed as
   * `(pointer << 32) | length`; the u64 reaches JS as a BigInt. The reply is
   * `{"address": …}` or `{"error": …}`, and the allocation is freed here. */
  async function solanaAta(owner, mint) {
    var tools = solanaKeyTools();
    var wasm = await solanaWasm(tools);
    if (typeof wasm.solana_ata !== 'function') {
      throw new Error('The calculation core cannot derive Solana token accounts (rebuild crates/rotor-wasm).');
    }
    var ownerBlob = tools.upload(wasm, String(owner));
    var mintBlob = null;
    var reply = null;
    try {
      mintBlob = tools.upload(wasm, String(mint));
      var packed = wasm.solana_ata(ownerBlob.pointer, ownerBlob.length, mintBlob.pointer, mintBlob.length);
      if (typeof packed !== 'bigint') throw new Error('unexpected ABI reply');
      var value = packed;
      var pointer = Number((value >> 32n) & 0xffffffffn) >>> 0;
      var length = Number(value & 0xffffffffn) >>> 0;
      if (!pointer || !length) throw new Error('The calculation core could not allocate the ATA reply.');
      try {
        reply = JSON.parse(tools.wasmText(wasm, pointer, length));
      } finally {
        wasm.dealloc(pointer, length);
      }
    } finally {
      if (mintBlob) wasm.dealloc(mintBlob.pointer, mintBlob.length);
      wasm.dealloc(ownerBlob.pointer, ownerBlob.length);
    }
    if (reply && typeof reply.address === 'string' && reply.address) return reply.address;
    throw new Error(reply && typeof reply.error === 'string' ? reply.error : 'Solana ATA derivation failed.');
  }

  function base64Bytes(text) {
    if (typeof root.atob !== 'function') throw new Error('Base64 decoding is unavailable.');
    var binary = root.atob(text);
    var bytes = new Uint8Array(binary.length);
    for (var index = 0; index < binary.length; index += 1) {
      bytes[index] = binary.charCodeAt(index);
    }
    return bytes;
  }

  function solanaMintBytes(mint, tools) {
    if (!tools || typeof tools.base58Decode !== 'function') {
      throw new Error('The Solana account reader did not load (/key-tools.js).');
    }
    var bytes = tools.base58Decode(String(mint));
    if (bytes.length !== 32) throw new Error('not a Solana mint address');
    return bytes;
  }

  /* A token account owns 165 bytes: the mint at 0..32 and the little-endian
   * u64 amount at 64..72. A wrong program owner or a foreign mint is an error
   * for that token, never a zero; a `null` account is a real zero. Decimals
   * come from the SSOT entry, never from the account. */
  function solanaAccountAmount(account, mintBytes) {
    if (account === null || account === undefined) return '0';
    if (!account || typeof account !== 'object') throw new Error('unexpected response');
    if (account.owner !== SOLANA_TOKEN_PROGRAM) throw new Error('not a token account');
    var data = account.data;
    var encoded = Array.isArray(data) ? data[0] : data;
    if (typeof encoded !== 'string' || !encoded) throw new Error('unexpected token account data');
    var bytes;
    try {
      bytes = base64Bytes(encoded);
    } catch (err) {
      throw new Error('unexpected token account data');
    }
    if (bytes.length < 72) throw new Error('unexpected token account data');
    for (var index = 0; index < 32; index += 1) {
      if (bytes[index] !== mintBytes[index]) throw new Error('wrong mint');
    }
    var amount = 0n;
    for (var offset = 71; offset >= 64; offset -= 1) {
      amount = (amount << 8n) | BigInt(bytes[offset]);
    }
    return amount.toString();
  }

  function solanaAtaChunks(addresses) {
    var chunks = [];
    for (var index = 0; index < addresses.length; index += SOLANA_ATA_CHUNK) {
      chunks.push(addresses.slice(index, index + SOLANA_ATA_CHUNK));
    }
    return chunks;
  }

  /* One unindexed read per chunk, providers in SSOT order (the official host
   * answers a browser 403, publicnode is the working fallback). The response
   * is one entry per requested account in the SAME ORDER, a `null` for an
   * account that does not exist. */
  async function solanaAccountValues(urls, addresses, options) {
    var signal = options && options.signal ? options.signal : null;
    var body = {
      jsonrpc: '2.0',
      id: 1,
      method: 'getMultipleAccounts',
      params: [addresses, { encoding: 'base64', commitment: 'confirmed' }]
    };
    var lastError = null;
    for (var index = 0; index < urls.length; index += 1) {
      try {
        var init = {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body)
        };
        if (signal) init.signal = signal;
        var data = await requestJson(urls[index], init);
        if (data && data.error && data.error.message) throw new Error(data.error.message);
        var values = data && data.result && data.result.value;
        if (!Array.isArray(values) || values.length !== addresses.length) {
          throw new Error('unexpected response');
        }
        return values;
      } catch (err) {
        if (signal && signal.aborted) throw err;
        lastError = err;
      }
    }
    throw lastError || new Error('unexpected response');
  }

  /* Derive every (owner, mint) ATA, then read the unique accounts in chunks of
   * 100. A derivation or account failure marks that token only; the native
   * balance is untouched. */
  async function solanaTokenReads(urls, unique, tokens, options) {
    var signal = options && options.signal ? options.signal : null;
    var results = {};
    unique.forEach(function (address) {
      results[address] = tokens.map(tokenEntry);
    });
    var tools = solanaKeyTools();
    var mints = [];
    var mintErrors = [];
    tokens.forEach(function (token, index) {
      try {
        mints[index] = solanaMintBytes(token.address, tools);
        mintErrors[index] = null;
      } catch (err) {
        mints[index] = null;
        mintErrors[index] = errorMessage(err);
      }
    });
    var spots = [];
    for (var addressIndex = 0; addressIndex < unique.length; addressIndex += 1) {
      if (signal && signal.aborted) throw signal.reason || new Error('Aborted');
      for (var tokenIndex = 0; tokenIndex < tokens.length; tokenIndex += 1) {
        var entry = results[unique[addressIndex]][tokenIndex];
        if (!mints[tokenIndex]) {
          entry.error = mintErrors[tokenIndex];
          continue;
        }
        try {
          var ata = await solanaAta(unique[addressIndex], tokens[tokenIndex].address);
          spots.push({ ata: ata, address: unique[addressIndex], tokenIndex: tokenIndex });
        } catch (err) {
          entry.error = errorMessage(err);
        }
      }
    }
    var byAta = {};
    spots.forEach(function (spot) {
      if (!byAta[spot.ata]) byAta[spot.ata] = [];
      byAta[spot.ata].push(spot);
    });
    var atas = Object.keys(byAta);
    var chunks = solanaAtaChunks(atas);
    for (var chunkIndex = 0; chunkIndex < chunks.length; chunkIndex += 1) {
      var chunk = chunks[chunkIndex];
      var values;
      try {
        values = await solanaAccountValues(urls, chunk, options);
      } catch (err) {
        if (signal && signal.aborted) throw err;
        var message = errorMessage(err);
        chunk.forEach(function (ata) {
          byAta[ata].forEach(function (spot) {
            results[spot.address][spot.tokenIndex].error = message;
          });
        });
        continue;
      }
      chunk.forEach(function (ata, index) {
        byAta[ata].forEach(function (spot) {
          var target = results[spot.address][spot.tokenIndex];
          try {
            target.amount = solanaAccountAmount(values[index], mints[spot.tokenIndex]);
          } catch (err) {
            target.error = errorMessage(err);
          }
        });
      });
    }
    return results;
  }

  async function solanaProvider(addresses, options) {
    var values = {};
    var unique = uniqueAddresses(addresses);
    if (!unique.length) return { values: values, errors: {} };
    var body = solanaBatchBody(unique);
    var urls = providers().byChain.solana.map(function (provider) { return provider.url; });
    var amounts = null;
    var lastError = null;
    for (var i = 0; i < urls.length; i += 1) {
      try {
        var data = await requestJson(urls[i], {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body)
        });
        var api = cacheApi();
        amounts = api && typeof api.parseSolanaAccounts === 'function'
          ? api.parseSolanaAccounts(data)
          : null;
        if (amounts) break;
        lastError = new Error('bad response');
      } catch (err) {
        lastError = err;
      }
    }
    if (!amounts) throw lastError || new Error('bad response');
    unique.forEach(function (address, index) {
      values[address] = { balance: amounts[index] || '0' };
    });
    var tokens = options && options.tokens === false ? [] : tokensForChain('solana');
    if (tokens.length) {
      var tokenResults;
      try {
        tokenResults = await solanaTokenReads(urls, unique, tokens);
      } catch (err) {
        var message = errorMessage(err);
        tokenResults = {};
        unique.forEach(function (address) {
          tokenResults[address] = tokens.map(function (token) {
            var entry = tokenEntry(token);
            entry.error = message;
            return entry;
          });
        });
      }
      unique.forEach(function (address) {
        if (values[address] && tokenResults[address]) values[address].tokens = tokenResults[address];
      });
    }
    return { values: values, errors: {} };
  }

  /* Sui's public JSON-RPC fullnodes are deprecated; GraphQL serves the same
   * MIST total with CORS enabled. */
  async function suiBalance(address) {
    var data = await fetchJson(providers().find('sui', 'graphql').url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        query: 'query($a: SuiAddress!){address(address:$a){balance(coinType:"0x2::sui::SUI"){totalBalance}}}',
        variables: { a: address }
      })
    });
    var api = cacheApi();
    var parsed = api && typeof api.parseSuiBalance === 'function'
      ? api.parseSuiBalance(data)
      : null;
    if (!parsed) throw new Error('unexpected response');
    return { balance: parsed.amount };
  }

  async function accountJson(url, options) {
    var response = await fetch(url, options);
    if (response.status === 404) return {};
    if (!response.ok) {
      var err = new Error('HTTP ' + response.status);
      err.status = response.status;
      throw err;
    }
    var text = await response.text();
    if (!text) return {};
    return JSON.parse(text);
  }

  async function perAddressProvider(addresses, fetcher) {
    var values = {};
    var errors = {};
    var unique = uniqueAddresses(addresses);
    var api = cacheApi();
    var limit = api ? api.createLimiter(BALANCE_LIMIT) : function (task) { return task(); };
    await Promise.all(unique.map(function (address) {
      return limit(async function () {
        try {
          var task = function () { return fetcher(address); };
          var value = api ? await api.withRetry(task, retryOptions()) : await task();
          /* TRON returns balance + tx metadata; the other per-address
           * providers return a bare balance. */
          values[address] = value && typeof value === 'object'
            ? value
            : { balance: String(value) };
        } catch (err) {
          errors[address] = errorMessage(err);
        }
      });
    }));
    return { values: values, errors: errors };
  }

  function tonCenterBalance(address) {
    return fetchJson(providers().find('ton', 'toncenter').url + '/getAddressBalance?address=' + encodeURIComponent(address))
      .then(function (data) {
        var api = cacheApi();
        var parsed = api && typeof api.parseTonBalance === 'function'
          ? api.parseTonBalance(data)
          : null;
        if (!parsed) throw new Error('unexpected response');
        return parsed.amount;
      });
  }

  function tronBalanceDirect(address) {
    return accountJson(providers().find('tron', 'tronscan').url + '/account?address=' + encodeURIComponent(address))
      .then(function (data) { return { balance: String(Number(data.balance || 0)) }; });
  }

  /* The coordinator's TRON response, mapped to the per-address value shape
   * the cache and the balance cell already use. */
  function tronValue(data) {
    if (!data || typeof data !== 'object' || data.chain !== 'tron') return null;
    var balance = data.balance_sun === null || data.balance_sun === undefined
      ? null
      : String(data.balance_sun);
    return {
      balance: balance,
      tx: typeof data.tx_count === 'number' && isFinite(data.tx_count) ? data.tx_count : undefined,
      lastTxAt: typeof data.last_tx_at === 'number' && isFinite(data.last_tx_at) ? data.last_tx_at : undefined
    };
  }

  async function tronBalance(address) {
    /* Same-origin first; only a static host (404) or a coordinator without
     * the key (501) falls back to the previous direct TronScan request. */
    var response = await fetch('/api/v1/chain/tron/address?address=' + encodeURIComponent(address));
    if (response.status === 404 || response.status === 501) return tronBalanceDirect(address);
    if (!response.ok) {
      var err = new Error('HTTP ' + response.status);
      err.status = response.status;
      throw err;
    }
    var data = await response.json();
    var value = tronValue(data);
    if (!value) throw new Error('unexpected response');
    return value;
  }

  /* One `triggerconstantcontract` per token, with hex addresses
   * (`visible:false`), as the wallet's token reads do. The decoder comes from
   * the shared key tools; without them a token read is an honest error, never
   * a zero. Used only on the per-address path (at most the five-address
   * threshold), so a TRON batch cannot turn into N×M requests. */
  async function tronTokenBalance(address, token) {
    var tools = root.RotorKeyTools;
    if (!tools || typeof tools.tronConstantBody !== 'function') {
      throw new Error('TRON token reads need the shared key tools');
    }
    var body = tools.tronConstantBody(address, token.address);
    var list = (providers().byChain.tron || []).filter(function (provider) {
      return provider.id === 'trongrid' || provider.id === 'publicnode';
    });
    var codec = cacheApi();
    var lastError = null;
    for (var index = 0; index < list.length; index += 1) {
      try {
        var data = await requestJson(list[index].url + '/wallet/triggerconstantcontract', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body)
        });
        var amount = codec && typeof codec.parseTronConstant === 'function'
          ? codec.parseTronConstant(data)
          : null;
        if (amount === null) throw new Error('unexpected response');
        return amount;
      } catch (err) {
        lastError = err;
      }
    }
    throw lastError || new Error('unexpected response');
  }

  async function tronBalanceWithTokens(address) {
    var value = await tronBalance(address);
    var tokens = tokensForChain('tron');
    if (!tokens.length) return value;
    value.tokens = [];
    for (var index = 0; index < tokens.length; index += 1) {
      var entry = tokenEntry(tokens[index]);
      try {
        entry.amount = await tronTokenBalance(address, tokens[index]);
      } catch (err) {
        entry.error = errorMessage(err);
      }
      value.tokens.push(entry);
    }
    return value;
  }

  function tronChunks(addresses) {
    var chunks = [];
    for (var i = 0; i < addresses.length; i += TRON_BATCH_MAX) {
      chunks.push(addresses.slice(i, i + TRON_BATCH_MAX));
    }
    return chunks;
  }

  /* One batch request per 60 addresses. Returns null when the batch route is
   * absent (static host 404 / coordinator without a key 501) so the caller
   * can use the per-address path; per-address provider failures stay in the
   * results map. */
  async function tronBatchProvider(addresses) {
    var values = {};
    var errors = {};
    var unique = uniqueAddresses(addresses);
    if (!unique.length) return { values: values, errors: errors };
    var chunks = tronChunks(unique);
    for (var i = 0; i < chunks.length; i += 1) {
      var chunk = chunks[i];
      var response = await fetch('/api/v1/chain/tron/addresses', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ addresses: chunk })
      });
      if (response.status === 404 || response.status === 501) return null;
      if (!response.ok) {
        var message = 'HTTP ' + response.status;
        chunk.forEach(function (address) { errors[address] = message; });
        continue;
      }
      var data = null;
      try { data = await response.json(); } catch (err) { data = null; }
      var results = data && data.results ? data.results : null;
      if (!results) {
        chunk.forEach(function (address) { errors[address] = 'unexpected response'; });
        continue;
      }
      chunk.forEach(function (address) {
        var item = results[address];
        if (!item) {
          errors[address] = 'Balance row missing from the provider.';
          return;
        }
        if (item.error) {
          errors[address] = String(item.error);
          return;
        }
        var value = tronValue(item);
        if (!value) {
          errors[address] = 'unexpected response';
          return;
        }
        values[address] = value;
      });
    }
    return { values: values, errors: errors };
  }

  function xrpBalance(address) {
    /* XRPScan redirects some accounts to its bulk dataset
     * (data.xrpscan.com/tx.json), which carries no CORS header; the browser
     * would fail the request anyway, and following it downloads a huge file.
     * A redirect is therefore an honest provider failure, never a balance. */
    return accountJson(providers().find('xrp', 'xrpscan').url + '/account/' + encodeURIComponent(address), {
      redirect: 'error'
    })
      .then(function (data) {
        /* 404 (unactivated account) comes back as {}: a real zero balance. */
        if (!data || typeof data !== 'object' || !Object.keys(data).length) return '0';
        var api = cacheApi();
        var parsed = api && typeof api.parseXrpAccount === 'function'
          ? api.parseXrpAccount(data)
          : null;
        if (!parsed) throw new Error('unexpected response');
        return { balance: parsed.amount, tx: parsed.tx === null ? undefined : parsed.tx };
      });
  }

  /* Haskoin `GET /address/balances?addresses=<csv>`: one row per requested
   * address in the SAME ORDER as the query, and the provider echoes the
   * address in CashAddr form even when a legacy address was sent. The rows
   * are therefore mapped back to the request list by index. One bad address
   * fails the whole call (HTTP 400), which the caller reports as an error for
   * every address, never as zero balances. */
  function haskoinBatchUrl(addresses) {
    var unique = uniqueAddresses(addresses);
    return providers().find('bitcoin-cash', 'haskoin').url +
      '/address/balances?addresses=' + unique.map(encodeURIComponent).join(',');
  }

  async function haskoinBchProvider(addresses) {
    var values = {};
    var errors = {};
    var unique = uniqueAddresses(addresses);
    if (!unique.length) return { values: values, errors: errors };
    var data = await requestJson(haskoinBatchUrl(unique));
    var api = cacheApi();
    var rows = api && typeof api.parseHaskoinBchBatch === 'function'
      ? api.parseHaskoinBchBatch(data, unique)
      : null;
    if (!rows) throw new Error('unexpected response');
    unique.forEach(function (address, index) {
      var row = rows[index];
      if (!row) {
        errors[address] = 'Balance row missing from the provider.';
        return;
      }
      values[address] = {
        balance: row.amount,
        tx: row.tx === null || row.tx === undefined ? undefined : row.tx
      };
    });
    return { values: values, errors: errors };
  }

  /* BlockCypher `GET /addrs/<addr1>;<addr2>;.../balance`: one request for the
   * whole page, one row per address in the SAME ORDER as the query. The body
   * is a JSON array for two or more addresses and a single object for one;
   * `parseBlockcypherDogeBatch` accepts both. A malformed or short body is an
   * honest error for every address, never a zero balance. The base URL comes
   * from the SSOT `blockcypher` entry, never from a literal in this file. */
  function blockcypherDogeBatchUrl(addresses) {
    var unique = uniqueAddresses(addresses);
    return providers().find('dogecoin', 'blockcypher').url +
      '/addrs/' + unique.map(encodeURIComponent).join(';') + '/balance';
  }

  async function blockcypherDogeProvider(addresses) {
    var values = {};
    var errors = {};
    var unique = uniqueAddresses(addresses);
    if (!unique.length) return { values: values, errors: errors };
    var data = await requestJson(blockcypherDogeBatchUrl(unique));
    var api = cacheApi();
    var rows = api && typeof api.parseBlockcypherDogeBatch === 'function'
      ? api.parseBlockcypherDogeBatch(unique, data)
      : null;
    if (!rows) {
      unique.forEach(function (address) {
        errors[address] = 'unexpected response';
      });
      return { values: values, errors: errors };
    }
    unique.forEach(function (address, index) {
      var row = rows[index];
      if (!row) {
        errors[address] = 'Balance row missing from the provider.';
        return;
      }
      values[address] = {
        balance: row.amount,
        received: row.received,
        tx: row.tx
      };
    });
    return { values: values, errors: errors };
  }

  /* TonAPI `POST /accounts/_bulk`: `{ account_ids: [...] }` answers
   * `{ accounts: [...] }` in the SAME ORDER as the request. The echoed
   * `address` is the raw `0:hex` form, so rows are mapped back by index,
   * never by string. A short/malformed body throws (the row shows the retry
   * state) instead of reporting a zero balance. `toncenter` stays for the
   * single-address `/key` page; the directories use this one-request batch. */
  function tonApiBatchUrl() {
    return providers().find('ton', 'tonapi').url + '/accounts/_bulk';
  }

  function parseTonApiAccounts(addresses, data) {
    var unique = uniqueAddresses(addresses);
    if (!data || !Array.isArray(data.accounts)) throw new Error('unexpected response');
    if (data.accounts.length !== unique.length) throw new Error('unexpected account count');
    var values = {};
    unique.forEach(function (address, index) {
      var account = data.accounts[index];
      if (!account || typeof account !== 'object') throw new Error('unexpected account row');
      var balance = account.balance === undefined || account.balance === null
        ? ''
        : String(account.balance);
      if (!/^\d+$/.test(balance)) throw new Error('unexpected account balance');
      values[address] = { balance: balance };
    });
    return values;
  }

  async function tonApiProvider(addresses) {
    var values = {};
    var errors = {};
    var unique = uniqueAddresses(addresses);
    if (!unique.length) return { values: values, errors: errors };
    var data = await requestJson(tonApiBatchUrl(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ account_ids: unique })
    });
    values = parseTonApiAccounts(unique, data);
    return { values: values, errors: errors };
  }

  /* The keyless LTC fallback declared in data/providers.json is an Esplora
   * instance: `GET /address/<address>` answers one JSON object per address and
   * the confirmed satoshi balance is decoded by the shared
   * `parseLitecoinSpaceAddress`. The base URL comes from the SSOT entry, never
   * from a literal in this file. */
  function litecoinSpaceProvider(addresses) {
    var entry = providers().find('litecoin', 'litecoinspace');
    if (!entry) {
      return Promise.resolve({
        values: {},
        errors: uniqueAddresses(addresses).reduce(function (errors, address) {
          errors[address] = 'No Litecoin Space provider for litecoin.';
          return errors;
        }, {})
      });
    }
    var base = entry.url;
    return perAddressProvider(addresses, function (address) {
      return requestJson(base + '/address/' + encodeURIComponent(address))
        .then(function (data) {
          var api = cacheApi();
          var parsed = api && typeof api.parseLitecoinSpaceAddress === 'function'
            ? api.parseLitecoinSpaceAddress(data)
            : null;
          if (!parsed) throw new Error('unexpected response');
          return { balance: parsed.amount };
        });
    });
  }

  /* SoChain v3 `GET /balance/<ticker>/<address>`: one request per address,
   * decimal coin strings converted by the shared `parseSochainBalance`. The
   * endpoint comes from the chain's provider list, never from this file. */
  function sochainProvider(meta, addresses) {
    var list = (providers().byChain[meta.chain] || []).filter(function (provider) {
      return provider.id === 'sochain';
    });
    if (!list.length) {
      return Promise.resolve({
        values: {},
        errors: uniqueAddresses(addresses).reduce(function (errors, address) {
          errors[address] = 'No SoChain provider for this chain.';
          return errors;
        }, {})
      });
    }
    var base = list[0].url;
    var ticker = meta.symbol;
    if (!ticker) {
      return Promise.resolve({
        values: {},
        errors: uniqueAddresses(addresses).reduce(function (errors, address) {
          errors[address] = 'No SoChain ticker for this chain.';
          return errors;
        }, {})
      });
    }
    /* SoChain's keyless budget is 2500 lookups a DAY per IP. Once it answers
     * 429 ("Limits reached") every further address would fail the same way, so
     * the first 429 stops the rest of the page: without this a 60-row page
     * turns one exhausted quota into ~240 failing lookups. Litecoin serves the
     * whole page through the keyless `litecoinspace` Esplora provider that the
     * SSOT already declares; Dogecoin serves it through one SSOT BlockCypher
     * batch request (`/addrs/<a;b;...>/balance`), though that provider's small
     * hourly quota counts each address and may also be exhausted, in which case
     * the rows keep the honest retry state; ZEC has no fallback. */
    var exhausted = null;
    var sochain = perAddressProvider(addresses, function (address) {
      if (exhausted) return Promise.reject(exhausted);
      return requestJson(base + '/balance/' + encodeURIComponent(ticker) + '/' + encodeURIComponent(address))
        .then(function (data) {
          var api = cacheApi();
          var parsed = api && typeof api.parseSochainBalance === 'function'
            ? api.parseSochainBalance(data)
            : null;
          if (!parsed) throw new Error('unexpected response');
          var amount = BigInt(parsed.confirmed) + BigInt(parsed.unconfirmed);
          if (amount < 0n) amount = 0n;
          return { balance: amount.toString() };
        })
        .catch(function (err) {
          if (Number(err && err.status) === 429) exhausted = err;
          throw err;
        });
    });
    if (meta.chain === 'litecoin') {
      return sochain.then(function (result) {
        return exhausted ? litecoinSpaceProvider(addresses) : result;
      });
    }
    if (meta.chain === 'dogecoin') {
      return sochain.then(function (result) {
        return exhausted ? blockcypherDogeProvider(addresses) : result;
      });
    }
    return sochain;
  }

  var FETCHERS = {
    'blockchain.info': function (meta, addresses) { return btcProvider(addresses); },
    'evm': evmProvider,
    'solana': function (meta, addresses, options) { return solanaProvider(addresses, options); },
    'sui': function (meta, addresses) { return perAddressProvider(addresses, suiBalance); },
    'tronscan': function (meta, addresses, options) {
      if (addresses.length > TRON_BATCH_THRESHOLD) {
        /* The coordinator batch route answers native balances only (no
         * contract argument), so a large page stays native-only: adding the
         * tokens here would be one request per address per token. */
        return tronBatchProvider(addresses).then(function (batch) {
          return batch || perAddressProvider(addresses, tronBalance);
        });
      }
      return perAddressProvider(
        addresses,
        options && options.tokens === false ? tronBalance : tronBalanceWithTokens
      );
    },
    'xrpscan': function (meta, addresses) { return perAddressProvider(addresses, xrpBalance); },
    'toncenter': function (meta, addresses) { return perAddressProvider(addresses, tonCenterBalance); },
    'tonapi': function (meta, addresses) { return tonApiProvider(addresses); },
    'haskoin-bch': function (meta, addresses) { return haskoinBchProvider(addresses); },
    'blockcypher-doge': function (meta, addresses) { return blockcypherDogeProvider(addresses); },
    'sochain': function (meta, addresses) { return sochainProvider(meta, addresses); }
  };

  function supportsProvider(name) {
    return Object.prototype.hasOwnProperty.call(FETCHERS, String(name));
  }

  /* Resolve the one provider path a chain uses. The caller supplies the
   * display unit; the chain family comes from data/chains.json. This is the
   * shared mapping the wallet top-assets view uses, so a chain wired here
   * cannot silently stay "not loaded" there. */
  function metaFor(chainSlug, options) {
    var chains = root.RotorChains;
    var chain = chains && chains.bySlug ? chains.bySlug[chainSlug] : null;
    if (!chain) return null;
    var settings = options || {};
    var base = {
      chain: chainSlug,
      symbol: settings.symbol || chain.symbol,
      decimals: settings.decimals === undefined ? chain.decimals : settings.decimals
    };
    if (chain.family === 'evm') return Object.assign({ provider: 'evm' }, base);
    if (chain.family === 'btc') {
      return chain.testnet ? null : Object.assign({ provider: 'blockchain.info' }, base);
    }
    if (chain.family === 'solana') return Object.assign({ provider: 'solana' }, base);
    if (chain.family === 'sui') return Object.assign({ provider: 'sui' }, base);
    if (chain.family === 'tron') return Object.assign({ provider: 'tronscan' }, base);
    if (chain.family === 'xrp') return Object.assign({ provider: 'xrpscan' }, base);
    if (chain.family === 'ton') return Object.assign({ provider: 'tonapi' }, base);
    if (chain.family === 'bch') return Object.assign({ provider: 'haskoin-bch' }, base);
    if (chain.family === 'ltc' || chain.family === 'doge' || chain.family === 'zcash') {
      return Object.assign({ provider: 'sochain' }, base);
    }
    return null;
  }

  /* `options.tokens === false` keeps a native-only read (the wallet asset
   * table) free of the stablecoin calls; every other consumer keeps them. */
  function fetchProvider(meta, addresses, options) {
    if (!meta || !supportsProvider(meta.provider)) {
      return Promise.resolve({ values: {}, errors: {} });
    }
    return FETCHERS[meta.provider](meta, addresses || [], options || {});
  }

  return {
    BALANCE_LIMIT: BALANCE_LIMIT,
    TRON_BATCH_THRESHOLD: TRON_BATCH_THRESHOLD,
    TRON_BATCH_MAX: TRON_BATCH_MAX,
    providers: Object.keys(FETCHERS),
    supportsProvider: supportsProvider,
    metaFor: metaFor,
    fetchProvider: fetchProvider,
    uniqueAddresses: uniqueAddresses,
    tokensForChain: tokensForChain,
    solanaBatchBody: solanaBatchBody,
    solanaTokenReads: solanaTokenReads,
    solanaAta: solanaAta,
    solanaAccountAmount: solanaAccountAmount,
    SOLANA_TOKEN_PROGRAM: SOLANA_TOKEN_PROGRAM,
    haskoinBatchUrl: haskoinBatchUrl,
    blockcypherDogeBatchUrl: blockcypherDogeBatchUrl,
    parseTonApiAccounts: parseTonApiAccounts,
    tronValue: tronValue,
    tronChunks: tronChunks
  };
}));
