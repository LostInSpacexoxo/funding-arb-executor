import { orders } from '../orders.js';
import { OrderRejected } from '../types.js';
import { D } from '../math.js';
import { numeric } from './shared.js';
import { RestClient } from '@siebly/hyperliquid-api';
import { check } from '../types.js';
import { funding, listed, market, receipt, rules, timeout, unit, venue } from './shared.js';

export const hyperliquid = venue({
  env: ['HYPERLIQUID_PRIVATE_KEY', 'HYPERLIQUID_ACCOUNT_ADDRESS'],
  // Leave accountAddress unset so getAccountAddress derives the actual signer.
  connect: (e) => new RestClient({ privateKey: e.HYPERLIQUID_PRIVATE_KEY }, timeout),
  async fetch(c, symbol) {
    const [spot, [perp, contexts]] = await Promise.all([c.getSpotMetadata(), c.getPerpAssetContexts()]);
    const token = spot.tokens.find((x) => x.name === symbol),
      usd = listed(spot.tokens.find((x) => x.name === 'USDC'));
    const pair = spot.universe.find((x) => x.tokens[0] === token?.index && x.tokens[1] === usd.index);
    const asset = perp.universe.findIndex((x) => x.name === symbol && !x.isDelisted);
    check(asset >= 0 && perp.collateralToken === usd.index, 'USDC perpetual unavailable');
    const [sb, pb] = await Promise.all([
      pair ? c.getOrderBook({ coin: pair.name }) : undefined,
      c.getOrderBook({ coin: symbol }),
    ]);
    function instrument(book: typeof pb, name: string, id: number, decimals: number, maxDecimals: number) {
      const levels = (rows: (typeof pb.levels)[0]) => rows.map((x) => [x.px, x.sz]);
      const step = unit(decimals);
      return market(
        { bids: levels(book.levels[0]), asks: levels(book.levels[1]) },
        {
          ...rules(name, unit(maxDecimals - decimals), step, step, 10),
          assetId: id,
          significantFigures: 5,
        },
      );
    }
    const f = listed(contexts[asset]);
    return {
      exchange: 'hyperliquid',
      symbol,
      quote: 'USDC',
      spot: sb && pair && token ? instrument(sb, pair.name, 10000 + pair.index, token.szDecimals, 8) : undefined,
      perp: instrument(pb, symbol, asset, perp.universe[asset]!.szDecimals, 6),
      ...funding(f.markPx, f.oraclePx, f.funding, 1, (Math.floor(pb.time / 3600000) + 1) * 3600000),
    };
  },
  broker: (c, e) => ({
    async validate() {
      const signer = await c.getAccountAddress(),
        role = await c.getUserRole({ user: signer });
      const owner = role.role === 'agent' ? role.data.user : role.role === 'user' ? signer : undefined;
      check(
        owner && owner.toLowerCase() === e.HYPERLIQUID_ACCOUNT_ADDRESS?.toLowerCase(),
        'Hyperliquid signer is not authorized for account',
      );
    },
    async countOpen(l) {
      return (await c.getOpenOrders({user:e.HYPERLIQUID_ACCOUNT_ADDRESS})).filter(o=>l.market==='spot' ? o.coin.startsWith('@') || o.coin.includes('/') : !o.coin.startsWith('@') && !o.coin.includes('/')).length;
    },
    async submit(l) {
      const r=await c.submitLimitOrder(orders.hyperliquid(l));
      if(r.status !== 'ok') throw new OrderRejected();
      const status=listed(r.response.data.statuses[0]);
      if('error' in status) throw new OrderRejected();
      if('filled' in status) return receipt(status.filled.oid,status.filled.totalSz);
      check('resting' in status,'Unknown order response');
      return receipt(status.resting.oid);
    },
    async inspect(_l,id) {
      const r=await c.getOrderStatus({user:e.HYPERLIQUID_ACCOUNT_ADDRESS,oid:id});
      check(r.status==='order','Order status unavailable');
      const o=r.order.order;
      return receipt(o.oid, /^(filled|canceled|rejected)$|(?:Canceled|Rejected|Cancel)$/.test(r.order.status) ? new D(o.origSz).minus(o.sz).toFixed() : undefined);
    },
    async cancel(l,id) {
      const r=await c.cancelOrders({cancels:[{a:listed(l.assetId),o:numeric(id)}]});
      check(r.status==='ok' && r.response.data.statuses[0]==='success','Cancellation unconfirmed');
    },
  }),
});
