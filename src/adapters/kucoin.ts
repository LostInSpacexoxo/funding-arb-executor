import { orders } from '../orders.js';
import { SpotClient, FuturesClient } from 'kucoin-api';
import { check } from '../types.js';
import { funding, market, hours, receipt, rules, timeout, venue } from './shared.js';

export const kucoin = venue({
  env: ['KUCOIN_API_KEY', 'KUCOIN_API_SECRET', 'KUCOIN_API_PASSPHRASE'],
  connect(e) {
    const auth = {
      apiKey: e.KUCOIN_API_KEY,
      apiSecret: e.KUCOIN_API_SECRET,
      apiPassphrase: e.KUCOIN_API_PASSPHRASE,
    };
    return { spot: new SpotClient(auth, timeout), perp: new FuturesClient(auth, timeout) };
  },
  quote: 'USDT',
  async spot(c, symbol) {
    const pair = { symbol: symbol + '-USDT' };
    const [info, book] = await Promise.all([c.spot.getSymbol(pair), c.spot.getOrderBookLevel20(pair)]);
    const s = info.data;
    check(s.symbol === pair.symbol && s.enableTrading, 'Spot market unavailable');
    return market(
      book.data,
      rules(pair.symbol, s.priceIncrement, s.baseIncrement, s.baseMinSize, s.minFunds),
    );
  },
  async perp(c, symbol) {
    const pair = { symbol: (symbol === 'BTC' ? 'XBT' : symbol) + 'USDTM' };
    // The typed wrapper uses private auth for this public resource in SDK 2.8.
    const current: ReturnType<typeof c.perp.getFundingRate> = c.perp.get(
      'api/v1/funding-rate/' + pair.symbol + '/current',
    );
    const [info, book, fr] = await Promise.all([
      c.perp.getSymbol(pair),
      c.perp.getPartOrderBookLevel2Depth20(pair),
      current,
    ]);
    const p = info.data;
    check(
      p.symbol === pair.symbol && p.status === 'Open' && !p.isInverse && p.expireDate == null,
      'Linear perpetual unavailable',
    );
    return {
      perp: market(book.data, rules(pair.symbol, p.tickSize, p.lotSize, p.lotSize, 0, p.multiplier)),
      ...funding(p.markPrice, p.indexPrice, fr.data.value, hours(fr.data.granularity), fr.data.fundingTime),
    };
  },
  broker: (c) => ({
    async validate(markets = ['spot', 'perp']) {
      await Promise.all([
        markets.includes('spot') && c.spot.getBalances(),
        markets.includes('perp') && c.perp.getBalance({ currency: 'USDT' }),
      ]);
    },
    async countOpen(l) {
      let total = 0;
      if (l.market === 'spot') {
        for (const symbol of (await c.spot.getHFActiveSymbols()).data.symbols)
          total += (await c.spot.getHFActiveOrdersPaginated({ symbol, pageSize: 1 })).data.totalNum;
      } else {
        for (const side of ['buy', 'sell'] as const)
          for (const type of ['limit', 'market', 'limit_stop', 'market_stop'] as const)
            total += (await c.perp.getOrders({ status: 'active', side, type, pageSize: 1 })).data.totalNum;
      }
      return total;
    },
    async submit(l) {
      if (l.market === 'spot') {
        const { data } = await c.spot.submitHFOrderSync(orders.kucoin.spot(l));
        return receipt(
          data.orderId,
          ['done', 'match'].includes(data.status) && Number(data.remainSize) === 0
            ? data.dealSize
            : undefined,
        );
      }
      return receipt((await c.perp.submitOrder(orders.kucoin.perp(l))).data.orderId);
    },
    async inspect(l, orderId) {
      if (l.market === 'spot') {
        const { data } = await c.spot.getHFOrderDetailsByOrderId({ orderId, symbol: l.instrument });
        return receipt(data.id, data.active === false ? data.dealSize : undefined);
      }
      const { data } = await c.perp.getOrderByOrderId({ orderId });
      return receipt(data.id, data.isActive === false ? data.dealSize : undefined);
    },
    async cancel(l, orderId) {
      if (l.market === 'spot') await c.spot.cancelHFOrder({ orderId, symbol: l.instrument });
      else await c.perp.cancelOrderById({ orderId });
    },
  }),
});
