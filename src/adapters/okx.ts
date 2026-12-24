import { boundedPage } from './shared.js';
import { orders } from '../orders.js';
import { OrderRejected } from '../types.js';
import { RestClient } from 'okx-api';
import { D } from '../math.js';
import { check } from '../types.js';
import { funding, hours, listed, market, receipt, rules, timeout, venue } from './shared.js';

export const okx = venue({
  env: ['OKX_API_KEY', 'OKX_API_SECRET', 'OKX_API_PASSPHRASE'],
  connect: (e) =>
    new RestClient(
      { apiKey: e.OKX_API_KEY, apiSecret: e.OKX_API_SECRET, apiPass: e.OKX_API_PASSPHRASE },
      timeout,
    ),
  quote: 'USDT',
  async spot(c, symbol) {
    const id = symbol + '-USDT';
    const [info, book] = await Promise.all([
      c.getInstruments({ instType: 'SPOT', instId: id }),
      c.getOrderBook({ instId: id, sz: '50' }),
    ]);
    const s = listed(info.find((x) => x.instId === id));
    check(s.state === 'live', 'Spot market unavailable');
    return market(listed(book[0]), rules(id, s.tickSz, s.lotSz, s.minSz, 0));
  },
  async perp(c, symbol) {
    const name = symbol + '-USDT',
      id = name + '-SWAP',
      pair = { instType: 'SWAP' as const, instId: id };
    const [info, book, fr, mark, index] = await Promise.all([
      c.getInstruments(pair),
      c.getOrderBook({ instId: id, sz: '50' }),
      c.getFundingRate({ instId: id }),
      c.getMarkPrice(pair),
      c.getIndexTickers({ instId: name }),
    ]);
    const p = listed(info.find((x) => x.instId === id)),
      f = listed(fr[0]);
    check(
      p.state === 'live' && p.ctType === 'linear' && p.ctValCcy === symbol,
      'Linear perpetual unavailable',
    );
    return {
      perp: market(
        listed(book[0]),
        rules(id, p.tickSz, p.lotSz, p.minSz, 0, new D(p.ctVal).times(p.ctMult || '1').toFixed()),
      ),
      ...funding(
        listed(mark[0]).markPx,
        listed(index[0]).idxPx,
        f.fundingRate,
        hours(Number(f.nextFundingTime) - Number(f.fundingTime)),
        f.fundingTime,
      ),
    };
  },
  broker: (c) => ({
    async validate() {
      await c.getBalance();
    },
    async countOpen(l) {
      return boundedPage(
        (await c.getOrderList({ instType: l.market === 'spot' ? 'SPOT' : 'SWAP', limit: '100' })).length,
        100,
      );
    },
    async submit(l) {
      const r = listed((await c.submitOrder(orders.okx(l)))[0]);
      if (r.sCode && r.sCode !== '0') throw new OrderRejected();
      return receipt(r.ordId);
    },
    async inspect(l, ordId) {
      const r = listed(
        (await c.getOrderDetails({ instId: l.instrument, ordId })).find((x) => x.ordId === ordId),
      );
      return receipt(
        ordId,
        ['filled', 'canceled', 'mmp_canceled'].includes(r.state) ? r.accFillSz : undefined,
      );
    },
    async cancel(l, ordId) {
      check(
        (await c.cancelOrder({ instId: l.instrument, ordId }))[0]?.sCode === '0',
        'Cancellation unconfirmed',
      );
    },
  }),
});
