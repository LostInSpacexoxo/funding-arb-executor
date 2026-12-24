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
  async fetch(c, symbol) {
    const name = symbol + '-USDT',
      swap = name + '-SWAP';
    const spot = { instId: name, instType: 'SPOT' as const },
      perp = { instId: swap, instType: 'SWAP' as const };
    const [si, pi, sb, pb, fr, mark, index] = await Promise.all([
      c.getInstruments(spot),
      c.getInstruments(perp),
      c.getOrderBook({ instId: name, sz: '50' }),
      c.getOrderBook({ instId: swap, sz: '50' }),
      c.getFundingRate({ instId: swap }),
      c.getMarkPrice(perp),
      c.getIndexTickers({ instId: name }),
    ]);
    const s = listed(si.find((x) => x.instId === name)),
      p = listed(pi.find((x) => x.instId === swap)),
      f = listed(fr[0]);
    check(
      s.state === 'live' && p.state === 'live' && p.ctType === 'linear' && p.ctValCcy === symbol,
      'Spot or base-valued linear swap unavailable',
    );
    return {
      exchange: 'okx',
      symbol,
      quote: 'USDT',
      spot: market(listed(sb[0]), rules(name, s.tickSz, s.lotSz, s.minSz, 0)),
      perp: market(
        listed(pb[0]),
        rules(swap, p.tickSz, p.lotSz, p.minSz, 0, new D(p.ctVal).times(p.ctMult || '1').toFixed()),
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
      return boundedPage((await c.getOrderList({instType:l.market==='spot'?'SPOT':'SWAP',limit:'100'})).length,100);
    },
    async submit(l) {
      const r = listed((await c.submitOrder(orders.okx(l)))[0]);
      if(r.sCode && r.sCode !== '0') throw new OrderRejected();
      return receipt(r.ordId);
    },
    async inspect(l,ordId) {
      const r = listed((await c.getOrderDetails({instId:l.instrument, ordId})).find(x => x.ordId===ordId));
      return receipt(ordId, ['filled','canceled','mmp_canceled'].includes(r.state) ? r.accFillSz : undefined);
    },
    async cancel(l,ordId) {
      check((await c.cancelOrder({instId:l.instrument, ordId}))[0]?.sCode==='0','Cancellation unconfirmed');
    },
  }),
});
