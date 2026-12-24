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
  async fetch(c, symbol) {
    const s = { symbol: symbol + '-USDT' },
      p = { symbol: (symbol === 'BTC' ? 'XBT' : symbol) + 'USDTM' };
    // The pinned getFundingRate wrapper routes this public resource through getPrivate.
    const current: Promise<Awaited<ReturnType<typeof c.perp.getFundingRate>>> = c.perp.get(
      'api/v1/funding-rate/' + p.symbol + '/current',
    );
    const [si, pi, sb, pb, fr] = await Promise.all([
      c.spot.getSymbol(s),
      c.perp.getSymbol(p),
      c.spot.getOrderBookLevel20(s),
      c.perp.getPartOrderBookLevel2Depth20(p),
      current,
    ]);
    const a = si.data,
      b = pi.data;
    check(
      a.symbol === s.symbol &&
        a.enableTrading &&
        b.symbol === p.symbol &&
        b.status === 'Open' &&
        !b.isInverse &&
        b.expireDate == null,
      'Spot or linear perpetual unavailable',
    );
    return {
      exchange: 'kucoin',
      symbol,
      quote: 'USDT',
      spot: market(sb.data, rules(s.symbol, a.priceIncrement, a.baseIncrement, a.baseMinSize, a.minFunds)),
      perp: market(pb.data, rules(p.symbol, b.tickSize, b.lotSize, b.lotSize, 0, b.multiplier)),
      ...funding(b.markPrice, b.indexPrice, fr.data.value, hours(fr.data.granularity), fr.data.fundingTime),
    };
  },
  broker: (c) => ({
    async validate() {
      await Promise.all([c.spot.getBalances(), c.perp.getBalance({ currency: 'USDT' })]);
    },
    async countOpen(l) {
      let total=0;
      if(l.market==='spot') {
        for(const symbol of (await c.spot.getHFActiveSymbols()).data.symbols)
          total += (await c.spot.getHFActiveOrdersPaginated({symbol,pageSize:1})).data.totalNum;
      } else {
        for(const side of ['buy','sell'] as const) for(const type of ['limit','market','limit_stop','market_stop'] as const)
          total += (await c.perp.getOrders({status:'active',side,type,pageSize:1})).data.totalNum;
      }
      return total;
    },
    async submit(l) {
      if(l.market === 'spot') {
        const {data} = await c.spot.submitHFOrderSync(orders.kucoin.spot(l));
        return receipt(data.orderId, ['done','match'].includes(data.status) && Number(data.remainSize) === 0 ? data.dealSize : undefined);
      }
      return receipt((await c.perp.submitOrder(orders.kucoin.perp(l))).data.orderId);
    },
    async inspect(l,orderId) {
      if(l.market === 'spot') {
        const {data} = await c.spot.getHFOrderDetailsByOrderId({orderId, symbol:l.instrument});
        return receipt(data.id, data.active === false ? data.dealSize : undefined);
      }
      const {data} = await c.perp.getOrderByOrderId({orderId});
      return receipt(data.id, data.isActive === false ? data.dealSize : undefined);
    },
    async cancel(l,orderId) {
      if(l.market === 'spot') await c.spot.cancelHFOrder({orderId, symbol:l.instrument});
      else await c.perp.cancelOrderById({orderId});
    },
  }),
});
