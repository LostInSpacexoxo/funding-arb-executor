import { orders } from '../orders.js';
import { OrderRejected } from '../types.js';
import { SpotClient, DerivativesClient } from '@siebly/kraken-api';
import { D } from '../math.js';
import { check } from '../types.js';
import { funding, listed, market, receipt, rules, timeout, unit, venue } from './shared.js';

export const kraken = venue({
  env: [
    'KRAKEN_SPOT_API_KEY',
    'KRAKEN_SPOT_API_SECRET',
    'KRAKEN_FUTURES_API_KEY',
    'KRAKEN_FUTURES_API_SECRET',
  ],
  connect: (e) => ({
    spot: new SpotClient({ apiKey: e.KRAKEN_SPOT_API_KEY, apiSecret: e.KRAKEN_SPOT_API_SECRET }, timeout),
    perp: new DerivativesClient(
      { apiKey: e.KRAKEN_FUTURES_API_KEY, apiSecret: e.KRAKEN_FUTURES_API_SECRET },
      timeout,
    ),
  }),
  quote: 'USD',
  async spot(c, symbol) {
    const pair = (symbol === 'BTC' ? 'XBT' : symbol) + 'USD';
    const [info, book] = await Promise.all([
      c.spot.getAssetPairs({ pair }),
      c.spot.getOrderBook({ pair, count: 50 }),
    ]);
    const [key, s] = listed(Object.entries(info.result).find(([, x]) => x.altname === pair));
    check(s.status === 'online', 'Spot market unavailable');
    return market(
      listed(book.result[key]),
      rules(pair, s.tick_size ?? unit(s.pair_decimals), unit(s.lot_decimals), s.ordermin, s.costmin),
    );
  },
  async perp(c, symbol) {
    const names = [symbol === 'BTC' ? 'XBT' : symbol, symbol].map((s) => 'PF_' + s + 'USD');
    const info = await c.perp.getInstruments();
    const p = listed(info.instruments.find((x) => names.includes(x.symbol.toUpperCase())));
    check(p.tradeable && !p.postOnly && p.type === 'flexible_futures', 'Linear perpetual unavailable');
    const params = { symbol: p.symbol };
    const [book, t, fr] = await Promise.all([
      c.perp.getOrderbook(params),
      c.perp.getTicker(params),
      c.perp.getHistoricalFundingRates(params),
    ]);
    check(t.ticker.tag === 'perpetual' && !t.ticker.suspended && !t.ticker.postOnly, 'Perpetual unavailable');
    const now = Date.parse(t.serverTime),
      rate = listed(fr.rates.at(-1)),
      start = Date.parse(rate.timestamp),
      interval = start - Date.parse(listed(fr.rates.at(-2)).timestamp);
    check(start <= now && now < start + interval, 'Funding observation is stale');
    const precision = p.contractValueTradePrecision;
    check(
      precision != null && Number.isInteger(precision) && Math.abs(precision) <= 30,
      'Invalid contract trade precision',
    );
    const step = new D(10).pow(-precision).toFixed();
    return {
      perp: market(book.orderBook, rules(p.symbol, p.tickSize, step, step, 0, p.contractSize)),
      ...funding(
        t.ticker.markPrice,
        t.ticker.indexPrice,
        rate.relativeFundingRate,
        interval / 3600000,
        start + interval,
      ),
    };
  },
  broker: (c) => ({
    async validate(markets = ['spot', 'perp']) {
      if (markets.includes('spot'))
        check((await c.spot.getAccountBalance()).error.length === 0, 'Kraken account validation failed');
      if (markets.includes('perp'))
        check((await c.perp.getAccounts()).result === 'success', 'Kraken account validation failed');
    },
    async countOpen(l) {
      return l.market === 'spot'
        ? Object.keys((await c.spot.getOpenOrders()).result.open).length
        : (await c.perp.getOpenOrders()).openOrders.length;
    },
    async submit(l) {
      if (l.market === 'spot') {
        const r = await c.spot.submitOrder(orders.kraken.spot(l));
        if (r.error?.some((e) => e.startsWith('EOrder:'))) throw new OrderRejected();
        return receipt(listed(r.result.txid?.[0]));
      }
      const r = await c.perp.submitOrder(orders.kraken.perp(l));
      if (
        ['insufficientAvailableFunds', 'invalidSize', 'wouldNotReducePosition', 'invalidPrice'].includes(
          r.sendStatus.status,
        )
      )
        throw new OrderRejected();
      return receipt(r.sendStatus.order_id, r.sendStatus.status === 'filled' ? l.quantity : undefined);
    },
    async inspect(l, id) {
      if (l.market === 'spot') {
        const r = listed((await c.spot.getOrders({ txid: id })).result[id]);
        return receipt(id, ['closed', 'canceled', 'expired'].includes(r.status) ? r.vol_exec : undefined);
      }
      const r = listed(
        (await c.perp.getOrderStatus({ orderIds: [id] })).orders.find((x) => x.order.orderId === id),
      );
      return receipt(
        id,
        ['CANCELLED', 'FULLY_EXECUTED', 'REJECTED'].includes(r.status) ? r.order.filled : undefined,
      );
    },
    async cancel(l, id) {
      if (l.market === 'spot')
        check((await c.spot.cancelOrder({ txid: id })).result.count === 1, 'Cancellation unconfirmed');
      else
        check(
          (await c.perp.cancelOrder({ order_id: id })).cancelStatus.status === 'cancelled',
          'Cancellation unconfirmed',
        );
    },
  }),
});
