import test from 'node:test';
import assert from 'node:assert/strict';
import { scanOpportunities, planFundingArb } from '../dist/index.js';
import { adapters, request } from './fixtures.mjs';

test('normalizes hourly funding and ranks carry and spread net of funding on the long', async () => {
  const result = await scanOpportunities({symbol:'BTC', exchanges:['gateio','kucoin','okx'], notionalUsd:80, takerFeeBps:5}, adapters());
  assert.equal(result.errors.length, 1);
  assert.equal(result.opportunities.length, 5);
  const spread = result.opportunities.find(o=>o.strategy==='perp-perp');
  assert.equal(spread.longExchange,'gateio');
  assert.equal(spread.shortExchange,'kucoin');
  assert.equal(spread.fundingSpread8h,'0.004');
  assert.equal(spread.aprPct,'438');
  assert.equal(spread.roundTripFeeBps,'20');
  assert.equal(spread.breakevenHours,'4');
  assert.equal(result.opportunities[0].fundingSpread8h,'0.008');
});

test('synchronizes contracts and base lots, emits exact venue quantities', async () => {
  const p=await planFundingArb(request,adapters());
  assert.deepEqual(p.reasons,[]);
  assert.equal(p.deltaImbalancePct,'0');
  assert.equal(p.legs[0].baseQuantity,p.legs[1].baseQuantity);
  assert.equal(p.legs[1].payload.size,7);
  assert.equal(p.legs[1].baseQuantity,'0.7');
});

test('denies cap, liquidity, breakeven and minimum violations',async () => {
  for(const [opts,match] of [
    [{maxNotionalUsd:50},/notional/i], [{maxBreakevenHours:1},/breakeven/i],
    [{notionalUsd:0.1},/minimum/i], [{maxOpenOrders:1},/open order/i],
  ]) {
    const p=await planFundingArb({...request,...opts},adapters());
    assert.equal(p.allowed,false);
    assert.match(p.reasons.join(' '),match);
  }
});
