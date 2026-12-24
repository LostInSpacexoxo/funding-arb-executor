import { baseSymbol, createAdapters } from './adapters/index.js';
import { D, limitPrice, matchLots, nonnegative, number, positive, top } from './math.js';
import { hyperliquidNotice, mapLeg } from './orders.js';
import {
  check,
  ScannerError,
  exchanges,
  safeMessage,
  type Adapters,
  type ArbPlan,
  type Book,
  type Exchange,
  type Leg,
  type Market,
  type Metrics,
  type PerpetualData,
  type Opportunity,
  type PlanOptions,
  type PlannedLeg,
  type RiskLimits,
  type ScanOptions,
  type Snapshot,
  type Strategy,
} from './types.js';
import type { Decimal } from 'decimal.js';

export function limits(o: RiskLimits) {
  const maxOpenOrders = o.maxOpenOrders ?? 4;
  check(Number.isSafeInteger(maxOpenOrders) && maxOpenOrders >= 0, 'Invalid open order cap');
  const slippage = nonnegative(o.maxSlippageBps ?? 50);
  check(slippage.lt(10000), 'Invalid slippage cap');
  return {
    notional: positive(o.maxNotionalUsd ?? 100),
    slippage,
    spread: nonnegative(o.maxSpreadBps ?? 50),
    imbalance: nonnegative(o.maxDeltaImbalancePct ?? 2),
    hours: nonnegative(o.maxBreakevenHours ?? 168),
    maxOpenOrders,
  };
}

function instrument(s: Snapshot, m: Market) {
  const result = s[m];
  check(result, 'Requested market is unavailable');
  return result;
}
function prices(book: Book) {
  const ask = top(book, 'asks'),
    bid = top(book, 'bids');
  check(ask.gte(bid), 'Crossed order book');
  const mid = ask.plus(bid).div(2);
  return { ask, bid, mid, spread: ask.minus(bid).div(mid).times(10000) };
}
function sweep(book: Book, buy: boolean, base: Decimal) {
  let left = base,
    cost = new D(0),
    last = new D(0);
  for (const [px, qty] of book[buy ? 'asks' : 'bids']) {
    last = positive(px);
    const take = D.min(left, positive(qty));
    cost = cost.plus(take.times(last));
    left = left.minus(take);
    if (left.isZero()) break;
  }
  check(left.isZero(), 'Insufficient order book depth');
  return { avg: cost.div(base), last };
}
function impact(book: Book, buy: boolean, base: Decimal) {
  const p = prices(book);
  const { avg } = sweep(book, buy, base);
  return avg
    .minus(p.mid)
    .times(buy ? 10000 : -10000)
    .div(p.mid);
}
function metrics(
  long: Snapshot,
  short: Snapshot,
  market: Market,
  q1: Decimal,
  q2: Decimal,
  fee: Decimal,
): Metrics {
  const a = instrument(long, market).book,
    b = instrument(short, 'perp').book;
  const normalized = (s: Snapshot) => {
    check(hasPerp(s), 'Funding unavailable');
    return number(s.fundingRate).times(8).div(positive(s.intervalHours));
  };
  const spread = normalized(short).minus(market === 'spot' ? 0 : normalized(long));
  const entry = impact(a, true, q1).plus(impact(b, false, q2));
  const exit = impact(a, false, q1).plus(impact(b, true, q2));
  const builderAllowance = [long, short].filter((s) => s.exchange === 'hyperliquid').length * 20;
  const fees = fee.times(4).plus(builderAllowance);
  const periods = spread.gt(0) ? fees.plus(entry).plus(exit).div(spread.times(10000)) : null;
  const buy = sweep(a, true, q1).avg,
    sell = sweep(b, false, q2).avg;
  return {
    fundingSpread8h: spread.toFixed(),
    aprPct: spread.times(109500).toFixed(),
    basisBps: sell.minus(buy).div(buy).times(10000).toFixed(),
    roundTripFeeBps: fees.toFixed(),
    builderFeeAllowanceBps: String(builderAllowance),
    entrySlippageBps: entry.toFixed(),
    exitSlippageBps: exit.toFixed(),
    breakevenPeriods: periods?.toFixed() ?? null,
    breakevenHours: periods?.times(8).toFixed() ?? null,
  };
}

function hasPerp(s: Snapshot): s is Snapshot & PerpetualData {
  return !!s.perp && s.fundingRate !== undefined && s.intervalHours !== undefined;
}
async function fetchSnapshot(adapters: Adapters, exchange: Exchange, symbol: string, markets?: Market[]) {
  check(exchanges.includes(exchange), 'Unknown exchange');
  try {
    const s = await adapters[exchange].fetch(symbol, markets);
    check(s.exchange === exchange && s.symbol === symbol, 'Market identity changed');
    return s;
  } catch (e) {
    throw new ScannerError(safeMessage(e, 'Market data unavailable'));
  }
}
export async function scanOpportunities(o: ScanOptions = {}, adapters = createAdapters()) {
  const symbol = baseSymbol(o.symbol ?? 'BTC'),
    venues = [...new Set(o.exchanges ?? exchanges)];
  const target = positive(o.notionalUsd ?? 100);
  check(!o.feeMode || ['maker', 'taker'].includes(o.feeMode), 'Invalid fee mode');
  const fee = nonnegative(o.feeMode === 'maker' ? (o.makerFeeBps ?? 2) : (o.takerFeeBps ?? 5));
  const snapshots: Snapshot[] = [],
    errors: { exchange: Exchange; message: string }[] = [];
  const results = await Promise.allSettled(venues.map((e) => fetchSnapshot(adapters, e, symbol)));
  for (const [i, r] of results.entries()) {
    if (r.status === 'fulfilled') {
      snapshots.push(r.value);
      for (const e of r.value.errors ?? [])
        errors.push({ exchange: venues[i]!, message: e.market + ' ' + e.message });
    } else errors.push({ exchange: venues[i]!, message: safeMessage(r.reason, 'Market data unavailable') });
  }
  const opportunities: Opportunity[] = [];
  function add(long: Snapshot, short: Snapshot, strategy: Strategy) {
    const market = strategy === 'spot-perp' ? 'spot' : 'perp';
    if (!long[market] || !short.perp) return;
    try {
      const q = target.div(D.max(prices(long[market].book).ask, prices(short.perp.book).bid));
      opportunities.push({
        strategy,
        symbol,
        longExchange: long.exchange,
        shortExchange: short.exchange,
        ...metrics(long, short, market, q, q, fee),
      });
    } catch (e) {
      errors.push({
        exchange: short.exchange,
        message:
          long.exchange + ' / ' + short.exchange + ' ' + strategy + ' ' + safeMessage(e, 'Invalid depth'),
      });
    }
  }
  for (const long of snapshots)
    for (const short of snapshots) {
      add(long, short, 'spot-perp');
      if (!hasPerp(long) || !hasPerp(short)) continue;
      const compare = number(short.fundingRate)
        .div(short.intervalHours)
        .cmp(number(long.fundingRate).div(long.intervalHours));
      if (
        long.exchange !== short.exchange &&
        (compare > 0 || (compare === 0 && long.exchange < short.exchange))
      )
        add(long, short, 'perp-perp');
    }
  opportunities.sort(
    (a, b) =>
      new D(b.fundingSpread8h).cmp(a.fundingSpread8h) ||
      new D(a.entrySlippageBps)
        .plus(a.exitSlippageBps)
        .cmp(new D(b.entrySlippageBps).plus(b.exitSlippageBps)),
  );
  return { symbol, snapshots, opportunities, errors };
}

export function buildLeg(
  s: Snapshot,
  market: Market,
  buy: boolean,
  base: Decimal,
  slip: Decimal,
  close = false,
  accountId?: string | number,
): PlannedLeg {
  const { book, rules } = instrument(s, market);
  const touch = top(book, buy ? 'asks' : 'bids');
  const price = limitPrice(touch, rules, buy, slip);
  const { avg, last } = sweep(book, buy, base);
  check(buy ? last.lte(price) : last.gte(price), 'Depth exceeds slippage cap');
  check(impact(book, buy, base).lte(slip), 'Expected fill exceeds midpoint slippage cap');
  const quantity = base.div(positive(rules.multiplier));
  check(
    quantity.mod(positive(rules.step)).isZero() && quantity.gte(rules.minSize) && quantity.gt(0),
    'Quantity below minimum or off lot grid',
  );
  check(base.times(D.min(avg, price)).gte(nonnegative(rules.minNotional)), 'Order below minimum notional');
  const leg: Leg = {
    market,
    accountId,
    instrument: rules.instrument,
    assetId: rules.assetId,
    side: buy ? 'buy' : 'sell',
    quantity: quantity.toFixed(),
    baseQuantity: base.toFixed(),
    price: price.toFixed(),
    estimatedPrice: avg.toFixed(),
    riskNotional: base.times(D.max(touch, price)).toFixed(),
    timeInForce: 'IOC',
    reduceOnly: close && market === 'perp',
  };
  const payload = mapLeg(s.exchange, leg);
  return { ...leg, exchange: s.exchange, rules, multiplier: rules.multiplier, payload };
}

export async function planFundingArb(options: PlanOptions, adapters = createAdapters()): Promise<ArbPlan> {
  const { strategy, longExchange, shortExchange } = options;
  check(strategy === 'spot-perp' || strategy === 'perp-perp', 'Invalid strategy');
  check(
    strategy === 'spot-perp' || longExchange !== shortExchange,
    'Perpetual spread requires distinct venues',
  );
  check(exchanges.includes(longExchange) && exchanges.includes(shortExchange), 'Unknown exchange');
  const symbol = baseSymbol(options.symbol),
    cap = limits(options),
    target = positive(options.notionalUsd ?? 100);
  const fee = nonnegative(options.takerFeeBps ?? 5);
  const request: PlanOptions = {
    symbol,
    strategy,
    longExchange,
    shortExchange,
    notionalUsd: target.toFixed(),
    takerFeeBps: fee.toFixed(),
    maxNotionalUsd: cap.notional.toFixed(),
    maxOpenOrders: cap.maxOpenOrders,
    maxSlippageBps: cap.slippage.toFixed(),
    maxSpreadBps: cap.spread.toFixed(),
    maxDeltaImbalancePct: cap.imbalance.toFixed(),
    maxBreakevenHours: cap.hours.toFixed(),
  };
  const warnings: string[] = [];
  if ([longExchange, shortExchange].includes('hyperliquid')) warnings.push(hyperliquidNotice);
  const reasons: string[] = [];
  const plan: ArbPlan = {
    request,
    warnings,
    reasons,
    legs: null,
    metrics: null,
    allowed: false,
    deltaImbalancePct: null,
  };
  if (target.gt(cap.notional)) reasons.push('Requested notional exceeds per-leg cap');
  if (cap.maxOpenOrders < 2) reasons.push('Two legs exceed open order cap');
  try {
    const m = strategy === 'spot-perp' ? 'spot' : 'perp';
    const longPromise = fetchSnapshot(
      adapters,
      longExchange,
      symbol,
      longExchange === shortExchange ? ['spot', 'perp'] : [m],
    );
    const [long, short] = await Promise.all([
      longPromise,
      longExchange === shortExchange ? longPromise : fetchSnapshot(adapters, shortExchange, symbol, ['perp']),
    ]);
    if (long.quote !== short.quote)
      warnings.push('USD, USDC and USDT are valued at parity. Quote-currency exposure remains.');
    const a = instrument(long, m),
      b = instrument(short, 'perp');
    const lp = prices(a.book),
      sp = prices(b.book);
    if (D.max(lp.spread, sp.spread).gt(cap.spread)) reasons.push('Bid/ask spread exceeds cap');
    const maxPrice = D.max(limitPrice(lp.ask, a.rules, true, cap.slippage), sp.bid);
    const [q1, q2] = matchLots(
      target.div(maxPrice),
      positive(a.rules.step).times(a.rules.multiplier),
      positive(b.rules.step).times(b.rules.multiplier),
    );
    const delta = q1.minus(q2).abs().times(100).div(D.max(q1, q2));
    plan.deltaImbalancePct = delta.toFixed();
    if (delta.gt(cap.imbalance)) reasons.push('Delta imbalance exceeds cap');
    plan.metrics = metrics(long, short, m, q1, q2, fee);
    if (plan.metrics.breakevenHours === null || new D(plan.metrics.breakevenHours).gt(cap.hours))
      reasons.push('Breakeven hours exceed cap');
    plan.legs = [
      buildLeg(
        long,
        m,
        true,
        q1,
        cap.slippage,
        false,
        m === 'spot' ? adapters[longExchange].spotAccountId : undefined,
      ),
      buildLeg(short, 'perp', false, q2, cap.slippage),
    ];
    if (plan.legs.some((l) => positive(l.riskNotional).gt(cap.notional)))
      reasons.push('Leg notional exceeds cap');
    if (longExchange === 'htx' && m === 'spot' && !plan.legs[0].accountId)
      warnings.push('HTX binds account-id to the validated spot account on submission.');
  } catch (e) {
    reasons.push(safeMessage(e, 'Market data unavailable'));
  }
  plan.allowed = !reasons.length && plan.legs !== null;
  return plan;
}
