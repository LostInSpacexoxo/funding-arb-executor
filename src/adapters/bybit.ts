import { orders } from '../orders.js';
import { OrderRejected } from '../types.js';
import { RestClientV5 } from 'bybit-api';
import { check } from '../types.js';
import { funding, listed, market, receipt, rules, timeout, venue } from './shared.js';

function ok<T>(r: { retCode: number; result: T }) {
  check(r.retCode === 0, 'Bybit rejected request');
  return r.result;
}
export const bybit = venue({
  env: ['BYBIT_API_KEY', 'BYBIT_API_SECRET'],
  connect: (e) => new RestClientV5({ key: e.BYBIT_API_KEY, secret: e.BYBIT_API_SECRET }, timeout),
  quote: 'USDT',
  async spot(c, symbol) {
    const pair = { symbol: symbol + 'USDT', category: 'spot' as const };
    const [info, depth] = await Promise.all([
      c.getInstrumentsInfo(pair),
      c.getOrderbook({ ...pair, limit: 50 }),
    ]);
    const s = listed(ok(info).list.find((x) => x.symbol === pair.symbol)),
      book = ok(depth);
    check(s.status === 'Trading', 'Spot market unavailable');
    return market(
      { bids: book.b, asks: book.a },
      rules(
        pair.symbol,
        s.priceFilter.tickSize,
        s.lotSizeFilter.basePrecision,
        s.lotSizeFilter.minOrderQty,
        s.lotSizeFilter.minOrderAmt,
      ),
    );
  },
  async perp(c, symbol) {
    const pair = { symbol: symbol + 'USDT', category: 'linear' as const };
    const [info, depth, ticker] = await Promise.all([
      c.getInstrumentsInfo(pair),
      c.getOrderbook({ ...pair, limit: 50 }),
      c.getTickers(pair),
    ]);
    const p = listed(ok(info).list.find((x) => x.symbol === pair.symbol)),
      book = ok(depth),
      f = listed(ok(ticker).list[0]);
    check(
      p.status === 'Trading' && p.contractType === 'LinearPerpetual' && p.settleCoin === 'USDT',
      'Linear perpetual unavailable',
    );
    return {
      perp: market(
        { bids: book.b, asks: book.a },
        rules(
          pair.symbol,
          p.priceFilter.tickSize,
          p.lotSizeFilter.qtyStep,
          p.lotSizeFilter.minOrderQty,
          p.lotSizeFilter.minNotionalValue,
        ),
      ),
      ...funding(f.markPrice, f.indexPrice, f.fundingRate, p.fundingInterval / 60, f.nextFundingTime),
    };
  },
  broker: (c) => ({
    async validate() {
      ok(await c.getWalletBalance({ accountType: 'UNIFIED' }));
    },
    async countOpen(l) {
      const category = l.market === 'spot' ? 'spot' : 'linear';
      const r = ok(
        await c.getActiveOrders({
          category,
          ...(category === 'linear' && { settleCoin: 'USDT' }),
          openOnly: 0,
          limit: 50,
        }),
      );
      return r.nextPageCursor ? Number.MAX_SAFE_INTEGER : r.list.length;
    },
    async submit(l) {
      const result = await c.submitOrder(orders.bybit(l));
      if ([110007, 110004, 110017, 170131].includes(result.retCode)) throw new OrderRejected();
      return receipt(ok(result).orderId);
    },
    async inspect(l, orderId) {
      const result = ok(
        await c.getHistoricOrders({
          category: l.market === 'spot' ? 'spot' : 'linear',
          symbol: l.instrument,
          orderId,
        }),
      );
      const r = listed(result.list.find((x) => x.orderId === orderId));
      return receipt(
        orderId,
        ['Filled', 'Cancelled', 'Rejected', 'PartiallyFilledCanceled', 'Deactivated'].includes(r.orderStatus)
          ? r.cumExecQty
          : undefined,
      );
    },
    async cancel(l, orderId) {
      ok(
        await c.cancelOrder({
          category: l.market === 'spot' ? 'spot' : 'linear',
          symbol: l.instrument,
          orderId,
        }),
      );
    },
  }),
});
