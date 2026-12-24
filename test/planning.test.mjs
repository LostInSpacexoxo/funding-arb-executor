import test from 'node:test';
import assert from 'node:assert/strict';
import { scanOpportunities, planFundingArb } from '../dist/index.js';
import { adapters, request } from './fixtures.mjs';

test('normalizes hourly funding and ranks carry and spread net of funding on the long', async () => {
  const result = await scanOpportunities(
    { symbol: 'BTC', exchanges: ['gateio', 'kucoin', 'okx'], notionalUsd: 80, takerFeeBps: 5 },
    adapters(),
  );
  assert.equal(result.errors.length, 1);
  assert.equal(result.opportunities.length, 5);
  const spread = result.opportunities.find((o) => o.strategy === 'perp-perp');
  assert.equal(spread.longExchange, 'gateio');
  assert.equal(spread.shortExchange, 'kucoin');
  assert.equal(spread.fundingSpread8h, '0.004');
  assert.equal(spread.aprPct, '438');
  assert.equal(spread.roundTripFeeBps, '20');
  assert.equal(spread.breakevenHours, '4');
  assert.equal(result.opportunities[0].fundingSpread8h, '0.008');
});

test('synchronizes contracts and base lots, emits exact venue quantities', async () => {
  const p = await planFundingArb(request, adapters());
  assert.deepEqual(p.reasons, []);
  assert.equal(p.deltaImbalancePct, '0');
  assert.equal(p.legs[0].baseQuantity, p.legs[1].baseQuantity);
  assert.equal(p.legs[1].payload.size, 7);
  assert.equal(p.legs[1].baseQuantity, '0.7');
});

test('denies cap, liquidity, breakeven and minimum violations', async () => {
  for (const [opts, match] of [
    [{ maxNotionalUsd: 50 }, /notional/i],
    [{ maxBreakevenHours: 1 }, /breakeven/i],
    [{ notionalUsd: 0.1 }, /minimum/i],
    [{ maxOpenOrders: 1 }, /open order/i],
  ]) {
    const p = await planFundingArb({ ...request, ...opts }, adapters());
    assert.equal(p.allowed, false);
    assert.match(p.reasons.join(' '), match);
  }
});

test('measures lot imbalance when an exact nonzero hedge exceeds the budget', async () => {
  const { snapshot } = await import('./fixtures.mjs');
  const venues = adapters({
    snapshot(e) {
      const s = snapshot(e);
      s.perp.rules.multiplier = e === 'gateio' ? '0.3' : '0.4';
      return s;
    },
  });
  const p = await planFundingArb({ ...request, strategy: 'perp-perp' }, venues);
  assert.equal(p.deltaImbalancePct, '25');
  assert.match(p.reasons.join(' '), /imbalance/);
});
test('uses all four book sweeps, both fee modes and conservative IOC limits', async () => {
  const { snapshot } = await import('./fixtures.mjs');
  const venues = adapters({
    snapshot(e) {
      const s = snapshot(e);
      s.spot.book = {
        asks: [
          ['101', '0.1'],
          ['103', '4'],
        ],
        bids: [
          ['99', '0.1'],
          ['97', '4'],
        ],
      };
      return s;
    },
  });
  const scan = await scanOpportunities(
    { symbol: 'BTC', exchanges: ['gateio', 'kucoin'], notionalUsd: 75, feeMode: 'maker', makerFeeBps: 1 },
    venues,
  );
  const c = scan.opportunities.find((x) => x.strategy === 'spot-perp');
  assert.equal(c.roundTripFeeBps, '4');
  assert.ok(Number(c.entrySlippageBps) > 100 && Number(c.exitSlippageBps) > 100);
  assert.ok(
    Math.abs(
      Number(c.breakevenPeriods) -
        (4 + Number(c.entrySlippageBps) + Number(c.exitSlippageBps)) / (Number(c.fundingSpread8h) * 10000),
    ) < 1e-10,
  );
  const p = await planFundingArb(request, venues);
  assert.match(p.reasons.join(' '), /spread/);
  assert.match(p.reasons.join(' '), /slippage/);
});
