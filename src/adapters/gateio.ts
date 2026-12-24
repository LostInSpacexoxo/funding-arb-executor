import { boundedPage } from './shared.js';
import { orders } from '../orders.js';
import { RestClient } from 'gateio-api';
import { D } from '../math.js';
import { check } from '../types.js';
import { funding, market, receipt, rules, timeout, unit, venue } from './shared.js';

export const gateio = venue({
  env: ['GATEIO_API_KEY', 'GATEIO_API_SECRET'],
  connect: (e) =>
    new RestClient(
      {
        apiKey: e.GATEIO_API_KEY,
        apiSecret: e.GATEIO_API_SECRET,
        customFetchFn: (url, init) =>
          fetch(url, { ...init, headers: { ...init.headers, 'X-Gate-Size-Decimal': '1' } }),
      },
      timeout,
    ),
  async fetch(c, symbol) {
    const name = symbol + '_USDT';
    const spot = { currency_pair: name },
      perp = { settle: 'usdt' as const, contract: name };
    const [s, p, sb, pb] = await Promise.all([
      c.getSpotCurrencyPair(spot),
      c.getFuturesContract(perp),
      c.getSpotOrderBook({ ...spot, limit: 50 }),
      c.getFuturesOrderBook({ ...perp, limit: 50 }),
    ]);
    check(
      s.id === name &&
        s.trade_status === 'tradable' &&
        p.name === name &&
        p.type === 'direct' &&
        (p.status == null || p.status === 'trading') &&
        !p.in_delisting,
      'Spot or linear contract unavailable',
    );
    const levels = (rows: typeof pb.bids) => rows.map((r) => [r.p, r.s]);
    return {
      exchange: 'gateio',
      symbol,
      quote: 'USDT',
      spot: market(
        sb,
        rules(name, unit(s.precision), unit(s.amount_precision), s.min_base_amount, s.min_quote_amount),
      ),
      perp: market(
        { bids: levels(pb.bids), asks: levels(pb.asks) },
        rules(
          name,
          p.order_price_round,
          p.enable_decimal ? p.order_size_min : 1,
          p.order_size_min,
          0,
          p.quanto_multiplier,
        ),
      ),
      ...funding(
        p.mark_price,
        p.index_price,
        p.funding_rate,
        Number(p.funding_interval) / 3600,
        Number(p.funding_next_apply) * 1000,
      ),
    };
  },
  broker: (c) => ({
    async validate() {
      await Promise.all([c.getSpotAccounts(), c.getFuturesAccount({ settle: 'usdt' })]);
    },
    async countOpen(l) {
      if(l.market==='spot') return (await c.getSpotOpenOrders({account:'spot',limit:100})).reduce((n,g)=>n+Number(g.total),0);
      return boundedPage((await c.getFuturesOrders({settle:'usdt',status:'open',limit:100})).length,100);
    },
    async submit(l) {
      if (l.market === 'spot') {
        const r = await c.submitSpotOrder(orders.gateio.spot(l));
        return receipt(r.id, ['closed','cancelled'].includes(r.status ?? '') ? r.filled_amount : undefined);
      }
      // @ts-expect-error The decimal-size protocol accepts a string in SDK 1.8.
      const r = await c.submitFuturesOrder(orders.gateio.perp(l));
      return receipt(r.id, r.status === 'finished' && r.left != null ? new D(r.size).abs().minus(new D(r.left).abs()).toFixed() : undefined);
    },
    async inspect(l, id) {
      if (l.market === 'spot') {
        const r = await c.getSpotOrder({order_id: id, currency_pair: l.instrument});
        return receipt(r.id, ['closed','cancelled'].includes(r.status ?? '') ? r.filled_amount : undefined);
      }
      const r = await c.getFuturesOrder({settle:'usdt', order_id:id});
      return receipt(r.id, r.status === 'finished' && r.left != null ? new D(r.size).abs().minus(new D(r.left).abs()).toFixed() : undefined);
    },
    async cancel(l, id) {
      if (l.market === 'spot') await c.cancelSpotOrder({ currency_pair: l.instrument, order_id: id });
      else await c.cancelFuturesOrder({ settle: 'usdt', order_id: id });
    },
  }),
});
