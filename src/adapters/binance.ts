import { orders } from '../orders.js';
import { MainClient, USDMClient } from 'binance';
import { check } from '../types.js';
import { funding, listed, market, numeric, receipt, rules, timeout, venue } from './shared.js';

interface Filter {
  filterType: string;
  stepSize?: string | number;
  minQty?: string | number;
  tickSize?: string | number;
  minNotional?: string | number;
  notional?: string | number;
}
function filters(name: string, values: Filter[]) {
  const lot = listed(values.find((f) => f.filterType === 'LOT_SIZE'));
  const minimum = listed(values.find((f) => f.filterType === 'MIN_NOTIONAL' || f.filterType === 'NOTIONAL'));
  return rules(
    name,
    listed(values.find((f) => f.filterType === 'PRICE_FILTER')).tickSize,
    lot.stepSize,
    lot.minQty,
    minimum.minNotional ?? minimum.notional,
  );
}
export const binance = venue({
  env: ['BINANCE_API_KEY', 'BINANCE_API_SECRET'],
  connect(e) {
    const auth = { api_key: e.BINANCE_API_KEY, api_secret: e.BINANCE_API_SECRET, disableTimeSync: true };
    return { spot: new MainClient(auth, timeout), perp: new USDMClient(auth, timeout) };
  },
  quote: 'USDT',
  async spot(c, symbol) {
    const pair = { symbol: symbol + 'USDT' };
    const [info, book] = await Promise.all([
      c.spot.getExchangeInfo(pair),
      c.spot.getOrderBook({ ...pair, limit: 50 }),
    ]);
    const s = listed(info.symbols.find((x) => x.symbol === pair.symbol));
    check(s.status === 'TRADING', 'Spot market unavailable');
    return market(book, filters(pair.symbol, s.filters));
  },
  async perp(c, symbol) {
    const pair = { symbol: symbol + 'USDT' };
    const [info, book, f, intervals] = await Promise.all([
      c.perp.getExchangeInfo(),
      c.perp.getOrderBook({ ...pair, limit: 50 }),
      c.perp.getMarkPrice(pair),
      c.perp.getFundingRates(),
    ]);
    const p = listed(info.symbols.find((x) => x.symbol === pair.symbol));
    check(
      p.status === 'TRADING' && p.contractType === 'PERPETUAL' && p.marginAsset === 'USDT',
      'USDT perpetual unavailable',
    );
    return {
      perp: market(book, filters(pair.symbol, p.filters)),
      ...funding(
        f.markPrice,
        f.indexPrice,
        f.lastFundingRate,
        intervals.find((x) => x.symbol === pair.symbol)?.fundingIntervalHours ?? 8,
        f.nextFundingTime,
      ),
    };
  },
  broker: (c) => ({
    async validate(markets = ['spot', 'perp']) {
      await Promise.all([
        markets.includes('spot') && c.spot.getAccountInformation(),
        markets.includes('perp') && c.perp.getAccountInformationV3(),
      ]);
    },
    async countOpen(l) {
      if (l.market === 'spot') return (await c.spot.getOpenOrders()).length;
      return (await c.perp.getAllOpenOrders()).length + (await c.perp.getOpenAlgoOrders()).length;
    },
    async submit(l) {
      const r = await c[l.market].submitNewOrder(orders.binance(l));
      return receipt(
        r.orderId,
        ['FILLED', 'EXPIRED', 'CANCELED', 'EXPIRED_IN_MATCH'].includes(r.status) ? r.executedQty : undefined,
      );
    },
    async inspect(l, id) {
      const r = await c[l.market].getOrder({ symbol: l.instrument, orderId: numeric(id) });
      return receipt(
        r.orderId,
        ['FILLED', 'EXPIRED', 'CANCELED', 'EXPIRED_IN_MATCH'].includes(r.status) ? r.executedQty : undefined,
      );
    },
    async cancel(l, id) {
      await c[l.market].cancelOrder({ symbol: l.instrument, orderId: numeric(id) });
    },
  }),
});
