/* Wallet sweep planner (pure browser/Node code, no DOM, no network).
 *
 * `planChain` turns one chain's snapshot into the ordered transaction plan a
 * sweep needs: every token transfer first, the native transfer last, the fee
 * pool reserved up front, and an explicit refusal when the arithmetic does not
 * work out. `formatPlan` renders the same plan for the review; it never adds a
 * transaction and never rounds a number.
 *
 * All amounts are atomic-unit integer strings (or BigInt) and every
 * computation is BigInt. The fee buffer is the same one the EVM send path
 * applies to `eth_estimateGas` (apps/site/wallet-evm.js: `bufferedGasLimit`,
 * +20 %, rounded up), so a planned fee is never smaller than the signed one.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.RotorSweep = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  var SSOT_ROOT = typeof globalThis !== 'undefined' ? globalThis : this;
  var AMOUNT = SSOT_ROOT.RotorAmount;

  /* The EVM send path's gas-limit buffer: 20 percent, rounded up. */
  var FEE_BUFFER_PERCENT = 20n;
  var HUNDRED = 100n;

  /* An atomic amount is a non-negative integer string (or BigInt). A Number
   * is refused: it cannot carry an 18-decimal amount exactly. */
  function toAtomic(value, what) {
    if (typeof value === 'bigint') {
      if (value < 0n) throw new Error('The ' + what + ' must not be negative.');
      return value;
    }
    if (typeof value !== 'string') {
      throw new Error('The ' + what + ' must be an atomic-unit integer string or BigInt.');
    }
    var text = value.trim();
    if (!/^\d+$/.test(text)) {
      throw new Error('The ' + what + ' must be a non-negative atomic-unit integer string; got "' +
        value + '".');
    }
    return BigInt(text);
  }

  function toDecimals(value, what) {
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 100) {
      throw new Error('The ' + what + ' must be a non-negative integer number of decimals.');
    }
    return value;
  }

  /* Ceil(fee x 1.2): the same rule as bufferedGasLimit in wallet-evm.js. */
  function bufferedFee(fee) {
    var buffered = (fee * (HUNDRED + FEE_BUFFER_PERCENT) + (HUNDRED - 1n)) / HUNDRED;
    if (buffered === 0n && fee > 0n) {
      throw new Error('The buffered fee is out of range.');
    }
    return buffered;
  }

  /* Plan one chain from a snapshot:
   *   { chain, native, nativeDecimals, minNativeSend, nativeSymbol?,
   *     tokens: [{ symbol, address, decimals, amount }],
   *     fees: { nativeTransfer, tokenTransfer } }
   *
   * Every fee is the atomic fee for one transaction. Token steps move the whole
   * token balance; the fee pool for them is the buffered token fee times the
   * number of token steps; the native step moves what is left after the pool
   * and its own fee.
   *
   * A zero-balance token is skipped (nothing to sweep), not refused. A nonzero
   * token without an SSOT contract is refused: it must be reported, never
   * silently dropped from the sweep. Any refusal empties `steps`, because a
   * partial plan is not the plan the user reviewed. */
  function planChain(snapshot) {
    if (!snapshot || typeof snapshot !== 'object') {
      throw new Error('The sweep snapshot is missing.');
    }
    var native = toAtomic(snapshot.native, 'native balance');
    var nativeDecimals = toDecimals(snapshot.nativeDecimals, 'native decimals');
    var minNativeSend = snapshot.minNativeSend === undefined
      ? 0n
      : toAtomic(snapshot.minNativeSend, 'minimum native send');
    var fees = snapshot.fees || {};
    var nativeFee = toAtomic(fees.nativeTransfer, 'native transfer fee');
    var tokenFee = bufferedFee(toAtomic(fees.tokenTransfer, 'token transfer fee'));
    var tokens = Array.isArray(snapshot.tokens) ? snapshot.tokens : [];

    var refusals = [];
    var tokenSteps = [];
    tokens.forEach(function (token) {
      var amount = toAtomic(token && token.amount, 'token amount');
      var symbol = token && typeof token.symbol === 'string' ? token.symbol.trim() : '';
      if (!symbol) throw new Error('The sweep snapshot has a token without a symbol.');
      if (amount === 0n) return;
      if (typeof token.address !== 'string' || !token.address.trim()) {
        refusals.push(symbol + ' is not in the SSOT: the token contract address is missing, ' +
          'so it is not swept.');
        return;
      }
      tokenSteps.push({
        kind: 'token',
        symbol: symbol,
        address: token.address.trim(),
        decimals: toDecimals(token.decimals, symbol + ' decimals'),
        amount: amount,
        fee: tokenFee
      });
    });

    var tokenFees = tokenFee * BigInt(tokenSteps.length);
    var nativeRemainder = native - tokenFees - nativeFee;

    if (native < tokenFees) {
      refusals.push('The native balance cannot cover the token transfer fees: ' +
        tokenSteps.length + ' token transfer' + (tokenSteps.length === 1 ? '' : 's') +
        ' need ' + tokenFees.toString() + ' but only ' + native.toString() + ' is available.');
    } else if (nativeRemainder <= 0n) {
      refusals.push('The native remainder after fees is not positive: ' +
        nativeRemainder.toString() + ' (token fees ' + tokenFees.toString() +
        ', native fee ' + nativeFee.toString() + ').');
    } else if (minNativeSend > 0n && nativeRemainder < minNativeSend) {
      refusals.push('The native remainder ' + nativeRemainder.toString() +
        ' is below the minimum send ' + minNativeSend.toString() + '.');
    }

    var steps = [];
    if (!refusals.length) {
      steps = tokenSteps.concat([{
        kind: 'native',
        symbol: snapshot.nativeSymbol || '',
        decimals: nativeDecimals,
        amount: nativeRemainder,
        fee: nativeFee
      }]);
    }

    return {
      steps: steps.map(function (step) {
        var out = {
          kind: step.kind,
          symbol: step.symbol,
          decimals: step.decimals,
          amount: step.amount.toString(),
          fee: step.fee.toString()
        };
        if (step.address) out.address = step.address;
        return out;
      }),
      tokenFees: tokenFees.toString(),
      nativeFee: nativeFee.toString(),
      nativeRemainder: nativeRemainder.toString(),
      refusals: refusals
    };
  }

  /* Render the plan for the review: one line per step (amount and fee), the
   * aggregate fee line, and one refusal line per reason. No DOM; the caller
   * owns the markup. `opts.nativeSymbol` names the native coin when the
   * snapshot did not carry it. */
  function formatPlan(plan, opts) {
    if (!plan || !Array.isArray(plan.steps) || !Array.isArray(plan.refusals)) {
      throw new Error('The sweep plan is missing; call planChain first.');
    }
    if (!AMOUNT || typeof AMOUNT.formatUnits !== 'function') {
      throw new Error('RotorAmount is not loaded; load amount.js before wallet-sweep.js.');
    }
    var lines = [];
    if (plan.refusals.length) {
      plan.refusals.forEach(function (reason) {
        lines.push('Refused: ' + reason);
      });
      return lines;
    }
    var settings = opts || {};
    var nativeStep = null;
    plan.steps.forEach(function (step) {
      if (step.kind === 'native') nativeStep = step;
    });
    if (!nativeStep) {
      throw new Error('The sweep plan has no native step; plan again before review.');
    }
    var nativeSymbol = settings.nativeSymbol || nativeStep.symbol || 'native';
    var nativeDecimals = nativeStep.decimals;

    plan.steps.forEach(function (step, index) {
      var prefix = 'Step ' + (index + 1) + ': ';
      if (step.kind === 'token') {
        lines.push(prefix + 'send ' + AMOUNT.formatUnits(step.amount, step.decimals) + ' ' +
          step.symbol + ' (' + step.address + '), fee up to ' +
          AMOUNT.formatUnits(step.fee, nativeDecimals) + ' ' + nativeSymbol);
      } else {
        lines.push(prefix + 'send ' + AMOUNT.formatUnits(step.amount, step.decimals) + ' ' +
          nativeSymbol + ', fee ' + AMOUNT.formatUnits(step.fee, nativeDecimals) + ' ' +
          nativeSymbol + '; the destination receives ' +
          AMOUNT.formatUnits(plan.nativeRemainder, nativeDecimals) + ' ' + nativeSymbol);
      }
    });
    lines.push('Fees: ' + AMOUNT.formatUnits(plan.tokenFees, nativeDecimals) + ' ' +
      nativeSymbol + ' for the token transfers + ' +
      AMOUNT.formatUnits(plan.nativeFee, nativeDecimals) + ' ' + nativeSymbol +
      ' for the native transfer.');
    return lines;
  }

  return {
    FEE_BUFFER_PERCENT: 20,
    bufferedFee: bufferedFee,
    planChain: planChain,
    formatPlan: formatPlan
  };
});
