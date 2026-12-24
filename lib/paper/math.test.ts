import { expect, it } from 'vitest';
import { applyFill, assertRiskWithinLimit, calculateTradeRisk, inputDecimal, toDecimal } from './math';

it.each(['1e10000', '1e-10000', '9'.repeat(129), '0x100', 'NaN', 'Infinity'])('rejects dangerous numeric input %s', value => {
  expect(() => toDecimal(value)).toThrow(/must/);
});

it('keeps risk rejection messages bounded even for large calculated risk', () => {
  expect(() => assertRiskWithinLimit(calculateTradeRisk(100, 99, '1e30', 'LONG'), 100000))
    .toThrow(/Trade risk 1.00000e\+27% exceeds/);
});

it('accepts exact database boundaries and rejects extra quantity or money precision', () => {
  expect(inputDecimal('99999999999999.999999', 'qty', 6).toFixed()).toBe('99999999999999.999999');
  expect(inputDecimal('9999999999999999.9999', 'price').toFixed()).toBe('9999999999999999.9999');
  expect(() => inputDecimal('100000000000000', 'qty', 6)).toThrow(/without rounding/);
  expect(() => inputDecimal('0.00001', 'price')).toThrow(/without rounding/);
});

it('rejects the half-microshare fill that previously split ledger and position quantities', () => {
  const state = { side: 'LONG' as const, status: 'OPEN' as const, qty: 1, avgEntry: 100,
    avgExit: null, closedQty: 0, realizedPnl: 0, fees: 0, cash: 1000 };
  expect(() => applyFill(state, { side: 'SELL', type: 'REDUCE', qty: '0.0000005', price: 100 })).toThrow(/without rounding/);
  const result = applyFill(state, { side: 'SELL', type: 'REDUCE', qty: '0.000001', price: 100 });
  expect(result.qty.toFixed()).toBe('0.999999');
  expect(result.closedQty.toFixed()).toBe('0.000001');
});

it('rejects derived accounting overflow before persistence', () => {
  expect(() => applyFill({ side: 'SHORT', status: 'PLANNED', qty: 0, avgEntry: null,
    avgExit: null, closedQty: 0, realizedPnl: 0, fees: 0, cash: 0 },
  { side: 'SELL', type: 'ENTRY', qty: '99999999999999', price: '9999999999999999' })).toThrow(/without rounding/);
});
