/* Local balance cache policy and storage.
 *
 * Pure TTL/merge/retry codec plus a thin IndexedDB adapter (memory fallback),
 * and the one stablecoin-span renderer the key page and both directories
 * share. Only public addresses, balances and transaction counts are stored;
 * private keys and mnemonic phrases never touch this module.
 *
 * Provider TTLs (documented contract):
 *   BTC / Bitcoin-family providers  60 s
 *   EVM providers                   30 s
 *   TRON and every other provider   60 s
 */
(function (root, factory) {
  var api = factory(root);
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root && typeof root === 'object') root.RotorBalanceCache = api;
}(typeof globalThis !== 'undefined' ? globalThis : this, function (root) {
  'use strict';

  var TTL_MS = { btc: 60000, evm: 30000, other: 60000 };
  var DB_NAME = 'rotor-balance-cache';
  var STORE_NAME = 'balances';

  function nowMs(now) {
    return typeof now === 'number' && isFinite(now) ? now : Date.now();
  }

  function providerKind(provider) {
    var name = String(provider || '').toLowerCase();
    if (name === 'mempool' || name === 'blockchain.info' || name === 'btc') return 'btc';
    if (name === 'evm' || name === 'eth' || name.indexOf('evm:') === 0) return 'evm';
    return 'other';
  }

  function ttlFor(provider) {
    return TTL_MS[providerKind(provider)];
  }

  function cacheKey(provider, chain, address) {
    return String(provider) + '|' + String(chain) + '|' + String(address);
  }

  /* ------------------------------------------------- provider response codecs
   * Raw bodies from the free public providers, decoded to the one shape the
   * pages cache: an atomic amount as a decimal string. A parser returns null
   * when the body does not carry a balance, so the caller can fail loud
   * instead of caching an invented zero. */

  function atomicAmount(value) {
    if (typeof value === 'string' && /^\d+$/.test(value)) return value;
    if (typeof value === 'number' && isFinite(value) && value >= 0 && Math.floor(value) === value) {
      return String(value);
    }
    return null;
  }

  /* XRPScan `/api/v1/account/<address>`: drops in `Balance` (a string); the
   * live body is flat, while `account_data.Balance` and `balance_drops` cover
   * the alternate shapes. An unactivated account answers 404 and the caller
   * treats it as zero. */
  function parseXrpAccount(data) {
    if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
    var account = data.account_data && typeof data.account_data === 'object' ? data.account_data : {};
    var amount = atomicAmount(account.Balance);
    if (amount === null) amount = atomicAmount(data.Balance);
    if (amount === null) amount = atomicAmount(data.balance_drops);
    if (amount === null) return null;
    var count = atomicAmount(account.TransactionCount);
    if (count === null) count = atomicAmount(data.transaction_count);
    if (count === null) count = atomicAmount(data.tx_count);
    return { amount: amount, tx: count === null ? null : Number(count) };
  }

  /* Solana JSON-RPC. `getBalance` returns {result:{value:<lamports>}}; the
   * unwrap also tolerates a bare number in `result`. */
  function parseSolanaBalance(data) {
    if (!data || typeof data !== 'object') return null;
    var result = data.result;
    if (result && typeof result === 'object' && !Array.isArray(result) && 'value' in result) {
      result = result.value;
    }
    var amount = atomicAmount(result);
    return amount === null ? null : { amount: amount };
  }

  /* `getMultipleAccounts` returns one entry per requested address in order;
   * a missing account is null and counts as zero. */
  function parseSolanaAccounts(data) {
    if (!data || typeof data !== 'object') return null;
    var value = data.result && data.result.value;
    if (!Array.isArray(value)) return null;
    return value.map(function (item) {
      if (!item || typeof item !== 'object') return '0';
      var amount = atomicAmount(item.lamports);
      return amount === null ? '0' : amount;
    });
  }

  /* Sui balance in MIST. The public JSON-RPC fullnodes now answer -32601
   * (deprecated in favour of gRPC), so the page queries the GraphQL endpoint;
   * the JSON-RPC `result.totalBalance` shape is still accepted. */
  function parseSuiBalance(data) {
    if (!data || typeof data !== 'object') return null;
    var result = data.result;
    if (result && typeof result === 'object') {
      var rpc = atomicAmount(result.totalBalance);
      if (rpc !== null) return { amount: rpc };
    }
    var gql = data.data && data.data.address && data.data.address.balance;
    var graphql = gql && typeof gql === 'object' ? atomicAmount(gql.totalBalance) : null;
    return graphql === null ? null : { amount: graphql };
  }

  /* TON Center `getAddressBalance`: nanotons in `result` (a string). */
  function parseTonBalance(data) {
    if (!data || typeof data !== 'object' || data.ok === false) return null;
    var amount = atomicAmount(data.result);
    return amount === null ? null : { amount: amount };
  }

  /* Stablecoin reads. One calldata builder and one uint256 decoder for the
   * key page and the directory batches, so an EVM token amount is parsed in
   * one place. A zero word is a real zero; a malformed word returns null and
   * the caller reports the token as unavailable, never as zero. */
  function evmBalanceOfData(address) {
    var text = String(address == null ? '' : address).trim().replace(/^0x/i, '');
    if (!/^[0-9a-fA-F]{40}$/.test(text)) {
      throw new Error('an EVM address is 20 bytes of hex');
    }
    return '0x70a08231' + text.toLowerCase().padStart(64, '0');
  }

  function parseUint256(hex) {
    if (typeof hex !== 'string') return null;
    var text = hex.trim().replace(/^0x/i, '');
    if (!text || !/^[0-9a-fA-F]+$/.test(text) || text.length > 64) return null;
    return BigInt('0x' + text).toString();
  }

  /* Solana `getTokenAccountsByOwner` (`jsonParsed`): one entry per token
   * account, with both the raw integer string and the display string. A body
   * without a value array is malformed and returns null. */
  function parseSolanaTokenAccounts(data) {
    if (!data || typeof data !== 'object') return null;
    var value = data.result && data.result.value;
    if (!Array.isArray(value)) return null;
    return value.map(function (item) {
      var info = item && item.account && item.account.data &&
        item.account.data.parsed && item.account.data.parsed.info;
      var amount = info && info.tokenAmount;
      if (!amount || typeof amount !== 'object') return null;
      return {
        amount: atomicAmount(amount.amount),
        uiAmountString: typeof amount.uiAmountString === 'string' ? amount.uiAmountString : null
      };
    });
  }

  /* TRON `triggerconstantcontract`: the uint256 sits in `constant_result[0]`. */
  function parseTronConstant(data) {
    if (!data || typeof data !== 'object') return null;
    var results = data.constant_result;
    if (!Array.isArray(results) || typeof results[0] !== 'string' || !results[0]) return null;
    return parseUint256(results[0]);
  }

  /* TonAPI `GET /v2/accounts/<address>/jettons/<jetton>`: raw units in
   * `balance`, already scaled by the jetton's own decimals. */
  function parseTonJettonBalance(data) {
    if (!data || typeof data !== 'object' || data.error) return null;
    return atomicAmount(data.balance);
  }

  /* BlockCypher `/v1/<chain>/main/addrs/<address>/balance`: atomic units in
   * `final_balance` (unconfirmed included) with `balance` as the fallback,
   * lifetime `total_received`, and the transaction counts `n_tx`/`final_n_tx`. */
  function parseBlockcypherBalance(data) {
    if (!data || typeof data !== 'object') return null;
    var amount = atomicAmount(data.final_balance);
    if (amount === null) amount = atomicAmount(data.balance);
    if (amount === null) return null;
    var txs = atomicAmount(data.final_n_tx);
    if (txs === null) txs = atomicAmount(data.n_tx);
    return {
      amount: amount,
      received: atomicAmount(data.total_received),
      txs: txs === null ? null : Number(txs)
    };
  }

  /* SoChain v3 `/balance/<ticker>/<address>` returns decimal coin strings, not
   * atomic units. Convert to atomic units (satoshis) without floats: pad or
   * truncate the fractional part to 8 digits and reject anything that is not
   * unsigned decimal. This is the one implementation for LTC/DOGE/ZEC; the
   * /key page, both directories and key-tools.js delegate here. */
  function sochainAtomic(value) {
    if (typeof value === 'number' && isFinite(value)) value = String(value);
    if (typeof value !== 'string') return null;
    var text = value.trim();
    if (!/^\d+(\.\d+)?$/.test(text)) return null;
    var parts = text.split('.');
    var fraction = (parts[1] || '').slice(0, 8);
    while (fraction.length < 8) fraction += '0';
    try {
      return BigInt(parts[0] + fraction);
    } catch (err) {
      return null;
    }
  }

  function parseSochainBalance(data) {
    if (!data || typeof data !== 'object' || data.status !== 'success') return null;
    var info = data.data;
    if (!info || typeof info !== 'object' || Array.isArray(info)) return null;
    var confirmed = sochainAtomic(info.confirmed);
    if (confirmed === null) return null;
    var unconfirmed = sochainAtomic(info.unconfirmed);
    return {
      confirmed: confirmed,
      unconfirmed: unconfirmed === null ? 0n : unconfirmed
    };
  }

  /* Esplora `GET /address/<address>`: the endpoint declared under litecoin in
   * data/providers.json answers this shape keyless with CORS. `chain_stats`
   * carries satoshi integers, so the confirmed balance is
   * `funded_txo_sum - spent_txo_sum` in BigInt and never touches a float. A
   * body without both sums is not a balance. */
  function parseLitecoinSpaceAddress(data) {
    if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
    var stats = data.chain_stats;
    if (!stats || typeof stats !== 'object' || Array.isArray(stats)) return null;
    var funded = atomicAmount(stats.funded_txo_sum);
    var spent = atomicAmount(stats.spent_txo_sum);
    if (funded === null || spent === null) return null;
    var amount = BigInt(funded) - BigInt(spent);
    if (amount < 0n) amount = 0n;
    return { amount: amount.toString() };
  }

  /* Like atomicAmount but tolerates the signed `unconfirmed` delta. */
  function signedAmount(value) {
    if (typeof value === 'string' && /^-?\d+$/.test(value)) return value;
    if (typeof value === 'number' && isFinite(value) && Math.floor(value) === value) {
      return String(value);
    }
    return null;
  }

  /* Haskoin `/bch/address/balances?addresses=<address>`: an array with one
   * entry per requested address, satoshis in `confirmed` + `unconfirmed`
   * (the latter may be negative) and the lifetime transaction count in `txs`. */
  function parseHaskoinBch(data) {
    if (!Array.isArray(data)) return null;
    var info = data[0];
    if (!info || typeof info !== 'object' || Array.isArray(info)) return null;
    var confirmed = atomicAmount(info.confirmed);
    var unconfirmed = signedAmount(info.unconfirmed);
    if (confirmed === null && unconfirmed === null) return null;
    var txs = atomicAmount(info.txs);
    return {
      confirmed: confirmed === null ? '0' : confirmed,
      unconfirmed: unconfirmed === null ? '0' : unconfirmed,
      txs: txs === null ? null : Number(txs)
    };
  }

  /* Haskoin's batch form (`/bch/address/balances?addresses=<csv>`) answers one
   * row per requested address in the same order, but echoes the address in
   * CashAddr form even when a legacy address was sent. The caller therefore
   * maps rows back to the request list by index. Returns one `{amount, tx}`
   * per input address, null for a malformed row, or null for the whole body
   * when the response is not an array or the length does not match. */
  function parseHaskoinBchBatch(data, addresses) {
    if (!Array.isArray(data) || !Array.isArray(addresses)) return null;
    if (data.length !== addresses.length) return null;
    return data.map(function (row) {
      var parsed = parseHaskoinBch([row]);
      if (!parsed) return null;
      var amount = BigInt(parsed.confirmed) + BigInt(parsed.unconfirmed);
      if (amount < 0n) amount = 0n;
      return {
        amount: amount.toString(),
        tx: parsed.txs === null ? null : parsed.txs
      };
    });
  }

  /* BlockCypher `GET /addrs/<addr1>;<addr2>;.../balance`: one row per requested
   * address in the SAME ORDER as the query. For two or more addresses the body
   * is a JSON array; for exactly one it is a single object, wrapped here. The
   * rows are mapped back to the request list by index: the page caps at 60 and
   * dedupes before calling, and BlockCypher preserves duplicates, so the echoed
   * address is never used as the key. Returns one `{amount, received, tx}` per
   * input address, or null for the whole body when the shape or length does not
   * match. A negative total clamps to zero like the Haskoin parser. */
  function blockcypherDogeAtomic(value) {
    if (value === undefined || value === null) return 0n;
    if (typeof value === 'number') {
      if (!isFinite(value) || Math.floor(value) !== value) return null;
      return BigInt(value);
    }
    if (typeof value !== 'string' || !/^-?\d+$/.test(value.trim())) return null;
    return BigInt(value.trim());
  }

  function parseBlockcypherDogeBatch(addresses, data) {
    if (!Array.isArray(addresses)) return null;
    if (addresses.length === 1 && data && typeof data === 'object' && !Array.isArray(data)) {
      data = [data];
    }
    if (!Array.isArray(data) || data.length !== addresses.length) return null;
    return data.map(function (item) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
      var balance = blockcypherDogeAtomic(item.balance);
      var received = blockcypherDogeAtomic(item.total_received);
      var tx = blockcypherDogeAtomic(item.n_tx);
      if (balance === null || received === null || tx === null) return null;
      if (balance < 0n) balance = 0n;
      if (received < 0n) received = 0n;
      return {
        amount: balance.toString(),
        received: received.toString(),
        tx: Number(tx)
      };
    });
  }

  /* A cached value's non-zero stablecoin entries. Used by both directory
   * pages for the "has balance" mark, so a USDT-only address counts. */
  function positiveTokens(value) {
    var out = [];
    var tokens = value && Array.isArray(value.tokens) ? value.tokens : [];
    tokens.forEach(function (token) {
      if (!token) return;
      try {
        if (BigInt(token.amount == null ? 0 : token.amount) > 0n) out.push(token);
      } catch (err) {
        /* a malformed amount is not a funded token */
      }
    });
    return out;
  }

  /* One renderer for the stablecoin spans, shared by the key page and both
   * directory pages. A zero never prints; a failed read is an explicit
   * "unavailable" span, never a fake zero. The caller supplies the line. */
  function appendTokenSpans(line, value) {
    if (!line || typeof line.appendChild !== 'function') return;
    if (typeof document === 'undefined') return;
    var amount = root && root.RotorAmount;
    if (!amount || typeof amount.coin !== 'function') return;
    var tokens = value && Array.isArray(value.tokens) ? value.tokens : [];
    tokens.forEach(function (token) {
      if (!token) return;
      if (token.error) {
        var failed = document.createElement('span');
        failed.className = 'token err';
        failed.textContent = String(token.symbol || 'token') + ' unavailable';
        failed.title = String(token.error);
        line.appendChild(failed);
        return;
      }
      var atomic;
      try {
        atomic = BigInt(token.amount == null ? 0 : token.amount);
      } catch (err) {
        return;
      }
      if (atomic <= 0n) return;
      var span = document.createElement('span');
      span.className = 'bal token has-balance';
      span.textContent = amount.coin(atomic, token.decimals) + ' ' + token.symbol;
      line.appendChild(span);
    });
  }

  function hasAddress(address) {
    return typeof address === 'string' && address.trim().length > 0;
  }

  function isSuccess(entry) {
    return !!entry && !entry.error && entry.value !== null && entry.value !== undefined;
  }

  function isFresh(entry, ttlOrProvider, now) {
    if (!isSuccess(entry)) return false;
    var ttl = typeof ttlOrProvider === 'number' ? ttlOrProvider : ttlFor(ttlOrProvider);
    var fetchedAt = Number(entry.fetchedAt);
    if (!isFinite(fetchedAt)) return false;
    var age = nowMs(now) - fetchedAt;
    return age >= 0 && age < ttl;
  }

  function isStale(entry, ttlOrProvider, now) {
    return !isFresh(entry, ttlOrProvider, now);
  }

  function shouldRefresh(entry, ttlOrProvider, now) {
    return !isSuccess(entry) || !isFresh(entry, ttlOrProvider, now);
  }

  function makeEntry(value, source, now) {
    return { value: value, fetchedAt: nowMs(now), source: source || null };
  }

  function makeErrorEntry(message, source, now) {
    return {
      value: null,
      fetchedAt: nowMs(now),
      source: source || null,
      error: String(message || 'failed')
    };
  }

  /* A failed refresh never replaces a good value: the cached success is
   * returned, and a failure-only record is kept only when there was nothing. */
  function mergeEntries(previous, next) {
    if (isSuccess(next)) return next;
    if (isSuccess(previous)) return previous;
    return next || previous || null;
  }

  function ageMs(entry, now) {
    if (!entry || !isFinite(Number(entry.fetchedAt))) return null;
    return Math.max(0, nowMs(now) - Number(entry.fetchedAt));
  }

  /* Relative label for an absolute timestamp in ms; the TRON balance rows use
   * it for the last-transaction age. */
  function relativeTime(at, now) {
    var diff = nowMs(now) - Number(at);
    if (!isFinite(diff) || diff < 0) return '';
    var seconds = Math.floor(diff / 1000);
    if (seconds < 60) return 'just now';
    var minutes = Math.floor(seconds / 60);
    if (minutes < 60) return minutes + 'm ago';
    var hours = Math.floor(minutes / 60);
    if (hours < 24) return hours + 'h ago';
    var days = Math.floor(hours / 24);
    if (days < 30) return days + 'd ago';
    var months = Math.floor(days / 30);
    if (months < 12) return months + 'mo ago';
    return Math.floor(months / 12) + 'y ago';
  }

  function ageLabel(entry, now) {
    var age = ageMs(entry, now);
    if (age === null) return '';
    if (age < 1000) return 'just now';
    if (age < 60000) return Math.round(age / 1000) + 's ago';
    if (age < 3600000) return Math.round(age / 60000) + 'm ago';
    return Math.round(age / 3600000) + 'h ago';
  }

  /* records: [{ key, entry }]; returns the keys that are missing, failed or
   * older than the provider TTL. This is the set the global refresh runs. */
  function selectStale(records, ttlOrProvider, now) {
    var time = nowMs(now);
    var out = [];
    (records || []).forEach(function (record) {
      if (record && record.key && shouldRefresh(record.entry, ttlOrProvider, time)) {
        out.push(record.key);
      }
    });
    return out;
  }

  /* One retry for transient failures. 429/5xx are retried within the same
   * attempt budget and then stop; other 4xx errors are not retried. */
  function defaultIsRetryable(err) {
    if (!err) return false;
    if (err.name === 'AbortError') return false;
    var status = Number(err.status || 0);
    if (status === 429 || status >= 500) return true;
    if (status >= 400 && status < 500) return false;
    return true;
  }

  function backoffDelay(attempt, options) {
    var opts = options || {};
    var base = typeof opts.baseDelay === 'number' ? opts.baseDelay : 400;
    var factor = typeof opts.factor === 'number' ? opts.factor : 2;
    var cap = typeof opts.maxDelay === 'number' ? opts.maxDelay : 8000;
    var jitter = typeof opts.jitter === 'number' ? opts.jitter : 0.3;
    var random = typeof opts.random === 'function' ? opts.random : Math.random;
    var raw = Math.min(cap, base * Math.pow(factor, Math.max(0, attempt)));
    var spread = raw * jitter;
    return Math.max(0, Math.round(raw - spread + random() * spread * 2));
  }

  function sleep(ms) {
    return new Promise(function (resolve) { setTimeout(resolve, ms); });
  }

  async function withRetry(task, options) {
    var opts = options || {};
    var attempts = Math.max(1, Number(opts.attempts) || 2);
    var isRetryable = typeof opts.isRetryable === 'function'
      ? opts.isRetryable
      : defaultIsRetryable;
    var attempt = 0;
    for (;;) {
      try {
        return await task(attempt);
      } catch (err) {
        attempt += 1;
        if (attempt >= attempts || !isRetryable(err)) throw err;
        await sleep(backoffDelay(attempt - 1, opts));
      }
    }
  }

  function createLimiter(limit) {
    var max = Math.max(1, Number(limit) || 1);
    var active = 0;
    var queue = [];
    function next() {
      if (active >= max || !queue.length) return;
      active += 1;
      var item = queue.shift();
      Promise.resolve()
        .then(item.task)
        .then(item.resolve, item.reject)
        .then(function () {
          active -= 1;
          next();
        });
    }
    return function run(task) {
      return new Promise(function (resolve, reject) {
        queue.push({ task: task, resolve: resolve, reject: reject });
        next();
      });
    };
  }

  function jitterDelay(maxMs) {
    var max = typeof maxMs === 'number' && maxMs > 0 ? maxMs : 400;
    return Math.floor(Math.random() * max);
  }

  function createMemoryStore() {
    var map = new Map();
    return {
      get: async function (key) { return map.has(key) ? map.get(key) : null; },
      put: async function (key, entry) { map.set(key, entry); },
      clear: async function () { map.clear(); },
      close: function () {}
    };
  }

  function requestPromise(request) {
    return new Promise(function (resolve, reject) {
      request.onsuccess = function () { resolve(request.result); };
      request.onerror = function () { reject(request.error); };
    });
  }

  function createStore(name) {
    if (typeof indexedDB === 'undefined') return Promise.resolve(createMemoryStore());
    var dbName = name || DB_NAME;
    return new Promise(function (resolve) {
      var request;
      try {
        request = indexedDB.open(dbName, 1);
      } catch (err) {
        resolve(createMemoryStore());
        return;
      }
      request.onupgradeneeded = function () {
        var db = request.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) db.createObjectStore(STORE_NAME);
      };
      request.onerror = function () { resolve(createMemoryStore()); };
      request.onblocked = function () { resolve(createMemoryStore()); };
      request.onsuccess = function () {
        var db = request.result;
        resolve({
          get: function (key) {
            return requestPromise(db.transaction(STORE_NAME, 'readonly').objectStore(STORE_NAME).get(key))
              .then(function (entry) { return entry || null; });
          },
          put: function (key, entry) {
            return requestPromise(db.transaction(STORE_NAME, 'readwrite').objectStore(STORE_NAME).put(entry, key))
              .then(function () { return entry; });
          },
          clear: function () {
            return requestPromise(db.transaction(STORE_NAME, 'readwrite').objectStore(STORE_NAME).clear());
          },
          close: function () { try { db.close(); } catch (err) { /* closed */ } }
        });
      };
    });
  }

  return {
    TTL_MS: TTL_MS,
    DB_NAME: DB_NAME,
    providerKind: providerKind,
    ttlFor: ttlFor,
    cacheKey: cacheKey,
    atomicAmount: atomicAmount,
    parseXrpAccount: parseXrpAccount,
    parseSolanaBalance: parseSolanaBalance,
    parseSolanaAccounts: parseSolanaAccounts,
    parseSolanaTokenAccounts: parseSolanaTokenAccounts,
    evmBalanceOfData: evmBalanceOfData,
    parseUint256: parseUint256,
    parseTronConstant: parseTronConstant,
    parseTonJettonBalance: parseTonJettonBalance,
    positiveTokens: positiveTokens,
    appendTokenSpans: appendTokenSpans,
    parseSuiBalance: parseSuiBalance,
    parseTonBalance: parseTonBalance,
    parseBlockcypherBalance: parseBlockcypherBalance,
    parseSochainBalance: parseSochainBalance,
    parseLitecoinSpaceAddress: parseLitecoinSpaceAddress,
    parseHaskoinBch: parseHaskoinBch,
    parseHaskoinBchBatch: parseHaskoinBchBatch,
    parseBlockcypherDogeBatch: parseBlockcypherDogeBatch,
    hasAddress: hasAddress,
    isSuccess: isSuccess,
    isFresh: isFresh,
    isStale: isStale,
    shouldRefresh: shouldRefresh,
    makeEntry: makeEntry,
    makeErrorEntry: makeErrorEntry,
    mergeEntries: mergeEntries,
    ageMs: ageMs,
    ageLabel: ageLabel,
    relativeTime: relativeTime,
    selectStale: selectStale,
    defaultIsRetryable: defaultIsRetryable,
    backoffDelay: backoffDelay,
    withRetry: withRetry,
    createLimiter: createLimiter,
    jitterDelay: jitterDelay,
    createStore: createStore,
    createMemoryStore: createMemoryStore
  };
}));
