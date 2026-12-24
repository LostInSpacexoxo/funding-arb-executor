import { boundedPage } from './shared.js';
import { orders } from '../orders.js';
import { SpotClient, FuturesClient } from '@siebly/htx-api';
import { check } from '../types.js';
import { funding, hours, listed, market, receipt, rules, timeout, unit, venue } from './shared.js';

export const htx = venue({
  env: ['HTX_API_KEY', 'HTX_API_SECRET'],
  connect(e) {
    const auth = { apiKey: e.HTX_API_KEY, apiSecret: e.HTX_API_SECRET };
    return { spot: new SpotClient(auth, timeout), perp: new FuturesClient(auth, timeout) };
  },
  async fetch(c, symbol) {
    const name = symbol.toLowerCase() + 'usdt',
      contract = symbol + '-USDT',
      params = { contract_code: contract };
    const [si, pi, sb, pb, fr, idx, mk] = await Promise.all([
      c.spot.getMarketSymbolsSettings({ symbols: name }),
      c.perp.getLinearSwapContractInfo(params),
      c.spot.getMarketDepth({ symbol: name, type: 'step0' }),
      c.perp.getLinearSwapMarketDepth({ ...params, type: 'step0' }),
      c.perp.getLinearSwapFundingRate(params),
      c.perp.getLinearSwapIndexPrice(params),
      c.perp.getLinearSwapMarkKlines({ ...params, period: '1min', size: 1 }),
    ]);
    const s = listed(si.data.find((x) => x.symbol === name)),
      p = listed(pi.data.find((x) => x.contract_code === contract));
    check(
      s.state === 'online' && p.contract_status === 1 && p.business_type === 'swap',
      'Spot or linear swap unavailable',
    );
    const f = fr.data,
      next = Number(f.funding_time);
    let interval = Number(f.next_funding_time) - next;
    if (!Number.isFinite(interval) || interval <= 0) {
      const h = await c.perp.getLinearSwapHistoricalFundingRate({ ...params, page_size: 3 });
      const previous = Math.max(...h.data.data.map((x) => Number(x.funding_time)).filter((t) => t < next));
      interval = next - previous;
    }
    return {
      exchange: 'htx',
      symbol,
      quote: 'USDT',
      spot: market(sb.tick, rules(name, unit(s.pp), unit(s.ap), s.lominoa ?? s.minoa ?? unit(s.ap), s.minov)),
      perp: market(pb.tick, rules(contract, p.price_tick, 1, 1, 0, p.contract_size)),
      ...funding(
        listed(mk.data[0]).close,
        listed(idx.data[0]).index_price,
        f.funding_rate,
        hours(interval),
        next,
      ),
    };
  },
  broker(c) {
    let account: number | undefined;
    return {
      async validate() {
        const [s, p] = await Promise.all([
          c.spot.getAccounts(),
          c.perp.getLinearSwapCrossAccountInfo({ margin_account: 'USDT' }),
        ]);
        check(p.status === 'ok', 'HTX cross account validation failed');
        account = listed(s.data.find((x) => x.type === 'spot' && x.state === 'working')).id;
      },
      async countOpen(l) {
        if(l.market==='spot') return boundedPage((await c.spot.getOpenOrders({'account-id':String(account),size:100})).data.length,100);
        return (await c.perp.getLinearSwapCrossOpenOrders()).data.total_size;
      },
      async submit(l) {
        if(l.market==='spot') {
          check(account !== undefined, 'HTX spot account unavailable');
          return receipt((await c.spot.submitOrder({...orders.htx.spot(l), 'account-id': account})).data);
        }
        return receipt((await c.perp.submitLinearSwapCrossOrder(orders.htx.perp(l))).data.order_id_str);
      },
      async inspect(l,orderId) {
        if(l.market==='spot') {
          const {data} = await c.spot.getOrder({orderId});
          return receipt(data.id, ['filled','canceled','partial-canceled'].includes(data.state) ? data['field-amount'] : undefined);
        }
        const r=listed((await c.perp.getLinearSwapCrossOrderInfo({contract_code:l.instrument, order_id:orderId})).data[0]);
        return receipt(r.order_id_str, [5,6,7].includes(r.status) ? r.trade_volume : undefined);
      },
      async cancel(l,orderId) {
        if(l.market==='spot') check((await c.spot.cancelOrderById({orderId})).status==='ok','Cancellation unconfirmed');
        else {
          const r=await c.perp.cancelLinearSwapCrossOrder({contract_code:l.instrument,order_id:orderId});
          check(r.data.errors.length===0 && r.data.successes,'Cancellation unconfirmed');
        }
      },
    };
  },
});
