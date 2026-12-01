/* Wallet sweep execution helpers (pure browser/Node code, no DOM).
 *
 * The planner in wallet-sweep.js owns the arithmetic. This module owns the
 * parts of running a sweep that can be tested without a browser:
 *
 *  - which mainnet chains an unlocked vault entry can sweep (only chains the
 *    entry has an address for: every EVM mainnet for an EVM key, TRON mainnet
 *    for a TRON key, nothing for a key with no send path);
 *  - destination validation through the existing EVM and TRON validators;
 *  - the exact relay request body (`{ raw }` and nothing else) and a fetch
 *    wrapper that routes `eth_sendRawTransaction` to the relay while every
 *    other JSON-RPC read still goes to the public provider;
 *  - the signed-TRON envelope for `wallet/broadcasthex` (the WASM core returns
 *    raw_data_hex + signature; this wraps them as the protobuf Transaction the
 *    node's broadcasthex expects — transport framing, not a second encoder);
 *  - receipt state parsing for EVM and TRON;
 *  - the sequential per-chain step runner: a failed step stops that chain and
 *    nothing is retried.
 *
 * No key material is accepted, stored or serialised here. The only bytes that
 * cross the relay are already signed.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.RotorSweepRun = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  var SSOT_ROOT = typeof globalThis !== 'undefined' ? globalThis : this;

  function errorText(err) {
    return err && err.message ? err.message : String(err);
  }

  function chainsApi() {
    return SSOT_ROOT.RotorChains || null;
  }

  /* Every mainnet chain this entry holds an address on. An EVM key derives the
   * same 0x address on every EVM chain, so all EVM mainnets qualify; a TRON key
   * holds one TRON address; a Bitcoin-family or ed25519 key has no sweep path
   * in this slice. Order follows the SSOT chain order. */
  function chainsForEntry(entryChain, chains) {
    var api = chains || chainsApi();
    if (!api || !api.bySlug || !Array.isArray(api.order)) return [];
    var entry = api.bySlug[entryChain];
    if (!entry) return [];
    var out = [];
    api.order.forEach(function (slug) {
      var chain = api.bySlug[slug];
      if (!chain || chain.testnet) return;
      if (entry.family === 'evm' && chain.family === 'evm') out.push(chain);
      else if (entry.family === 'tron' && chain.family === 'tron') out.push(chain);
    });
    return out;
  }

  /* The stablecoins a sweep discovers on one chain. The EVM chains carry the
   * list in `tokens`; TRON carries USDT/USDC in its SunSwap token table, so the
   * same SSOT record is read rather than a page-local contract copy. */
  function stablecoinsForChain(chain) {
    if (!chain) return [];
    var list = Array.isArray(chain.tokens)
      ? chain.tokens
      : (chain.swap && Array.isArray(chain.swap.tokens) ? chain.swap.tokens : []);
    return list.filter(function (token) {
      return token && typeof token.address === 'string' && token.address &&
        (token.symbol === 'USDT' || token.symbol === 'USDC');
    }).map(function (token) {
      return {
        symbol: token.symbol,
        address: token.address,
        decimals: token.decimals
      };
    });
  }

  /* Validate one destination against every family in the selection. The EVM
   * and TRON validators are the ones the send forms already use: a sweep must
   * not invent a second address parser. Returns the value to review and sign
   * (the EVM form is the normalized/checksummed address). */
  function validateDestination(destination, families, deps) {
    var text = typeof destination === 'string' ? destination.trim() : '';
    if (!text) throw new Error('Enter the destination address.');
    var apis = deps || {};
    var evm = apis.evm || SSOT_ROOT.RotorEvmSend;
    var tron = apis.tron || SSOT_ROOT.RotorKeyTools;
    var selected = Array.isArray(families) ? families : [];
    if (!selected.length) throw new Error('Select at least one network to sweep.');
    var normalized = text;
    if (selected.indexOf('evm') >= 0) {
      if (!evm || typeof evm.normalizeAddress !== 'function') {
        throw new Error('The EVM address validator is not loaded.');
      }
      normalized = evm.normalizeAddress(text, 'destination');
    }
    if (selected.indexOf('tron') >= 0) {
      if (!tron || typeof tron.tronHexAddress !== 'function') {
        throw new Error('The TRON address validator is not loaded.');
      }
      try {
        tron.tronHexAddress(text);
      } catch (err) {
        throw new Error('That is not a TRON mainnet address (T...): ' + errorText(err));
      }
      if (selected.indexOf('evm') >= 0) {
        throw new Error('One address cannot be both an EVM and a TRON destination; ' +
          'choose networks of one family.');
      }
    }
    return normalized;
  }

  /* All sweep targets are mainnet, so the session arm is mandatory. This is
   * checked again before every signed step. */
  function assertSweepArmed(armed) {
    if (armed !== true) {
      throw new Error('Mainnet signing is not armed. Tick "I understand that a mainnet ' +
        'transaction spends real funds and cannot be reversed" before planning the sweep.');
    }
  }

  /* Bind a provider token read to the SSOT token. The contract address is the
   * identity: the same symbol on a different contract (or a provider that
   * rewrites the symbol) must never be swept as the planned token. A read
   * without an address (older provider payload) falls back to the symbol. */
  function matchSweepToken(token, reads, family) {
    var list = Array.isArray(reads) ? reads : [];
    var wanted = String(token && token.address ? token.address : '').trim();
    var normalize = function (address) {
      var text = String(address == null ? '' : address).trim();
      return family === 'evm' ? text.toLowerCase() : text;
    };
    if (wanted) {
      var wantedKey = normalize(wanted);
      for (var i = 0; i < list.length; i += 1) {
        if (list[i] && typeof list[i].address === 'string' && list[i].address.trim() &&
            normalize(list[i].address) === wantedKey) {
          return list[i];
        }
      }
    }
    /* Only a read without an address may fall back to the symbol: a read that
     * names a different contract is not this token even if the symbol matches. */
    for (var j = 0; j < list.length; j += 1) {
      var candidate = list[j];
      if (!candidate) continue;
      var hasAddress = typeof candidate.address === 'string' && candidate.address.trim() !== '';
      if (!hasAddress && candidate.symbol === token.symbol) return candidate;
    }
    return null;
  }

  /* A TRC-20 transfer without staked bandwidth burns bandwidth as well as
   * energy. TRON charges 1,000 SUN per byte and a transfer is about 345 bytes,
   * so one transaction burns about 345,000 SUN (0.345 TRX). The provider's
   * triggerconstantcontract answer carries only energy fields, so this is the
   * documented conservative constant. */
  var TRON_BANDWIDTH_FEE_SUN = 345000n;

  function tronTokenFeeSun(energyFeeSun) {
    var energy = BigInt(energyFeeSun === undefined ? 0 : energyFeeSun);
    if (energy < 0n) throw new Error('The TRON energy fee must not be negative.');
    return energy + TRON_BANDWIDTH_FEE_SUN;
  }

  function relayPath(chainSlug) {
    if (typeof chainSlug !== 'string' || !/^[a-z0-9][a-z0-9-]*$/.test(chainSlug)) {
      throw new Error('Unknown relay chain "' + String(chainSlug) + '".');
    }
    return '/api/v1/relay/' + chainSlug;
  }

  /* The one accepted relay body: a signed raw transaction, 0x-prefixed hex,
   * whole bytes, and no other key. A key, a seed or a signature secret cannot
   * be added to this object by a caller. */
  function relayBody(raw) {
    if (typeof raw !== 'string') {
      throw new Error('The relay needs a signed raw transaction as a hex string.');
    }
    var text = raw.trim().toLowerCase();
    if (!/^0x[0-9a-f]+$/.test(text)) {
      throw new Error('The signed transaction is not 0x-prefixed hex.');
    }
    if ((text.length - 2) % 2 !== 0) {
      throw new Error('The signed transaction has an odd number of hex digits.');
    }
    return { raw: text };
  }

  /* The relay returns the provider's answer verbatim: either a JSON-RPC
   * envelope, a bare result, or an error. Surface an error string unchanged. */
  function pickRelayResult(response) {
    if (response === null || response === undefined) {
      throw new Error('The relay returned an empty answer.');
    }
    if (typeof response === 'object' && response.error) {
      var detail = response.error;
      throw new Error(typeof detail === 'string'
        ? detail
        : (detail.message || JSON.stringify(detail)));
    }
    if (typeof response === 'object' && response.result !== undefined) {
      return response.result;
    }
    return response;
  }

  function parseInitBody(init) {
    if (!init || typeof init.body !== 'string') return null;
    try {
      return JSON.parse(init.body);
    } catch (err) {
      return null;
    }
  }

  /* A fetchJson wrapper for the existing EVM confirm path. It intercepts the
   * one write (`eth_sendRawTransaction`) and hands its raw bytes to the relay;
   * every read (chain id, receipt, fees) still goes straight to the provider.
   * `send(body)` must perform the POST and resolve to the relay's JSON. */
  function createRelayFetch(options) {
    var settings = options || {};
    var fetchJson = settings.fetchJson;
    var send = settings.send;
    var chain = settings.chain;
    if (typeof fetchJson !== 'function' || typeof send !== 'function') {
      throw new Error('The relay wrapper needs fetchJson and send functions.');
    }
    relayPath(chain);
    return function relayFetch(url, init) {
      var body = parseInitBody(init);
      if (body && body.method === 'eth_sendRawTransaction') {
        var raw = Array.isArray(body.params) ? body.params[0] : null;
        var payload = relayBody(raw);
        return Promise.resolve(send(payload)).then(function (response) {
          return {
            jsonrpc: '2.0',
            id: body.id === undefined ? 1 : body.id,
            result: pickRelayResult(response)
          };
        });
      }
      return fetchJson(url, init);
    };
  }

  /* ---------------------------------------------------- signed TRON envelope */

  function hexToBytes(text) {
    if (!/^[0-9a-f]*$/.test(text) || text.length % 2 !== 0) {
      throw new Error('Malformed hex bytes.');
    }
    var out = new Uint8Array(text.length / 2);
    for (var i = 0; i < out.length; i += 1) {
      out[i] = parseInt(text.slice(i * 2, i * 2 + 2), 16);
    }
    return out;
  }

  function bytesToHex(bytes) {
    var out = '';
    for (var i = 0; i < bytes.length; i += 1) {
      out += bytes[i].toString(16).padStart(2, '0');
    }
    return out;
  }

  function varint(value) {
    var out = [];
    var rest = value;
    while (rest >= 0x80) {
      out.push((rest % 0x80) | 0x80);
      rest = Math.floor(rest / 0x80);
    }
    out.push(rest);
    return out;
  }

  /* The node's wallet/broadcasthex takes a full protobuf Transaction:
   * field 1 (raw_data) as bytes, field 2 (signature) as 65 bytes. The WASM
   * core returns the same two pieces as `raw_data_hex` and `signature`, so
   * this only frames them; it does not re-encode the transaction body. */
  function tronSignedRaw(signed) {
    if (!signed || typeof signed !== 'object') {
      throw new Error('There is no signed TRON transaction to relay.');
    }
    var rawHex = typeof signed.raw_data_hex === 'string'
      ? signed.raw_data_hex.trim().toLowerCase()
      : '';
    var signature = typeof signed.signature === 'string'
      ? signed.signature.trim().toLowerCase()
      : '';
    if (!/^[0-9a-f]+$/.test(rawHex) || rawHex.length % 2 !== 0) {
      throw new Error('The signed TRON transaction has no valid raw_data_hex.');
    }
    if (!/^[0-9a-f]{130}$/.test(signature)) {
      throw new Error('The signed TRON transaction has no 65-byte signature.');
    }
    var raw = hexToBytes(rawHex);
    var sig = hexToBytes(signature);
    var head = [0x0a].concat(varint(raw.length));
    var tail = [0x12, 0x41].concat(Array.prototype.slice.call(sig));
    var body = new Uint8Array(head.length + raw.length + tail.length);
    body.set(head, 0);
    body.set(raw, head.length);
    body.set(tail, head.length + raw.length);
    return '0x' + bytesToHex(body);
  }

  /* TRON `wallet/broadcasthex` answers `{result: true}` on acceptance. A
   * refusal carries a code and a message; both are surfaced unchanged. */
  function assertTronBroadcast(response) {
    if (response && response.result === true) return response;
    var detail = '';
    if (response && response.code) detail += ' (' + response.code + ')';
    if (response && response.message) detail += ' ' + response.message;
    if (!detail) detail = ' ' + JSON.stringify(response);
    throw new Error('The relay rejected the TRON transaction' + detail + '.');
  }

  /* ------------------------------------------------------------- receipts */

  function evmReceiptState(response) {
    if (!response || typeof response !== 'object') return { state: 'pending' };
    if (response.error) {
      return {
        state: 'failed',
        error: response.error.message || 'the provider reported an error'
      };
    }
    var receipt = response.result;
    if (receipt === null || receipt === undefined) return { state: 'pending' };
    if (typeof receipt !== 'object') {
      return { state: 'failed', error: 'the provider returned an unexpected receipt' };
    }
    if (receipt.blockNumber === undefined || receipt.blockNumber === null) {
      return { state: 'pending' };
    }
    if (receipt.status === '0x1') return { state: 'success' };
    if (receipt.status === '0x0') {
      return { state: 'failed', error: 'The transaction reverted on chain.' };
    }
    /* A pre-Byzantium receipt has no status field; a mined receipt is the
     * only success signal available. */
    return { state: 'success' };
  }

  function tronReceiptState(info) {
    if (!info || typeof info !== 'object') return { state: 'pending' };
    var reported = info.Error || info.error;
    if (reported) return { state: 'failed', error: String(reported) };
    var receipt = info.receipt;
    if (receipt && receipt.result && receipt.result !== 'SUCCESS') {
      return { state: 'failed', error: 'The transaction failed on chain (' + receipt.result + ').' };
    }
    if (Number(info.blockNumber) > 0 || Number(info.blockTimeStamp) > 0) {
      return { state: 'success' };
    }
    return { state: 'pending' };
  }

  function receiptState(family, response) {
    return family === 'tron' ? tronReceiptState(response) : evmReceiptState(response);
  }

  /* ------------------------------------------------------- chain execution */

  /* Run one chain's steps strictly in order. The first failure is recorded and
   * ends this chain; nothing after it runs and nothing is retried. `hooks`
   * (`onStart`, `onStep`) let the page paint progress without owning the
   * order. `execute(step)` resolves to `{ hash }`. */
  async function runChainSteps(chain, steps, execute, hooks) {
    if (typeof execute !== 'function') throw new Error('A sweep step needs an executor.');
    var options = hooks || {};
    var list = Array.isArray(steps) ? steps : [];
    var results = [];
    for (var index = 0; index < list.length; index += 1) {
      var step = list[index];
      if (typeof options.onStart === 'function') options.onStart(step, index);
      var row;
      try {
        var outcome = (await execute(step, index)) || {};
        row = {
          chain: chain,
          step: step,
          status: 'confirmed',
          hash: outcome.hash || null
        };
      } catch (err) {
        row = {
          chain: chain,
          step: step,
          status: 'failed',
          hash: null,
          error: errorText(err)
        };
        results.push(row);
        if (typeof options.onStep === 'function') options.onStep(row, index);
        break;
      }
      results.push(row);
      if (typeof options.onStep === 'function') options.onStep(row, index);
    }
    return results;
  }

  /* The review's total line: counts only. Native coins on different chains do
   * not add up, so no cross-chain amount is invented. */
  function summarizePlans(plans) {
    var total = {
      chains: 0,
      transactions: 0,
      tokens: 0,
      refusals: 0,
      errors: 0,
      executable: false
    };
    (Array.isArray(plans) ? plans : []).forEach(function (entry) {
      total.chains += 1;
      if (entry && entry.error) {
        total.errors += 1;
        return;
      }
      var plan = entry && entry.plan;
      if (!plan || !Array.isArray(plan.steps)) return;
      if (plan.refusals && plan.refusals.length) total.refusals += 1;
      total.transactions += plan.steps.length;
      plan.steps.forEach(function (step) {
        if (step.kind === 'token') total.tokens += 1;
      });
    });
    total.executable = total.chains > 0 && total.errors === 0 &&
      total.refusals === 0 && total.transactions > 0;
    return total;
  }

  return {
    chainsForEntry: chainsForEntry,
    stablecoinsForChain: stablecoinsForChain,
    matchSweepToken: matchSweepToken,
    TRON_BANDWIDTH_FEE_SUN: TRON_BANDWIDTH_FEE_SUN,
    tronTokenFeeSun: tronTokenFeeSun,
    validateDestination: validateDestination,
    assertSweepArmed: assertSweepArmed,
    relayPath: relayPath,
    relayBody: relayBody,
    pickRelayResult: pickRelayResult,
    createRelayFetch: createRelayFetch,
    assertTronBroadcast: assertTronBroadcast,
    tronSignedRaw: tronSignedRaw,
    receiptState: receiptState,
    evmReceiptState: evmReceiptState,
    tronReceiptState: tronReceiptState,
    runChainSteps: runChainSteps,
    summarizePlans: summarizePlans
  };
});
