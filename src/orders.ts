import { randomUUID } from 'node:crypto';
import { numeric, listed } from './adapters/shared.js';
import type { Exchange, Leg } from './types.js';

export const hyperliquidNotice =
  '@siebly/hyperliquid-api sets referral code SIEBLY and can request main-wallet approval for a 0.1% builder fee.';

// Keep SDK-generated routing headers, broker tags and client IDs under SDK control.
export const orders = {
  gateio: {
    spot: (l: Leg) =>
      ({
        currency_pair: l.instrument,
        type: 'limit',
        account: 'spot',
        side: l.side,
        amount: l.quantity,
        price: l.price,
        time_in_force: 'ioc',
        action_mode: 'FULL',
      }) as const,
    perp: (l: Leg) =>
      ({
        settle: 'usdt',
        contract: l.instrument,
        size: (l.side === 'sell' ? '-' : '') + l.quantity,
        price: l.price,
        tif: 'ioc',
        reduce_only: l.reduceOnly,
        action_mode: 'FULL',
      }) as const,
  },
  kucoin: {
    spot: (l: Leg) =>
      ({
        symbol: l.instrument,
        clientOid: listed(l.clientId),
        price: l.price,
        side: l.side,
        timeInForce: 'IOC',
        type: 'limit',
        size: l.quantity,
      }) as const,
    perp: (l: Leg) =>
      ({
        symbol: l.instrument,
        clientOid: listed(l.clientId),
        price: l.price,
        side: l.side,
        timeInForce: 'IOC',
        type: 'limit',
        size: numeric(l.quantity),
        leverage: 1,
        reduceOnly: l.reduceOnly,
      }) as const,
  },
  binance: (l: Leg) =>
    ({
      symbol: l.instrument,
      side: l.side === 'buy' ? 'BUY' : 'SELL',
      type: 'LIMIT',
      timeInForce: 'IOC',
      price: numeric(l.price),
      quantity: numeric(l.quantity),
      newOrderRespType: 'RESULT',
      ...(l.reduceOnly && { reduceOnly: 'true' as const }),
    }) as const,
  bybit: (l: Leg) =>
    ({
      symbol: l.instrument,
      category: l.market === 'spot' ? 'spot' : 'linear',
      side: l.side === 'buy' ? 'Buy' : 'Sell',
      orderType: 'Limit',
      timeInForce: 'IOC',
      qty: l.quantity,
      price: l.price,
      ...(l.market === 'perp' && { reduceOnly: l.reduceOnly }),
    }) as const,
  okx: (l: Leg) =>
    ({
      instId: l.instrument,
      tdMode: l.market === 'spot' ? 'cash' : 'cross',
      ordType: 'ioc',
      side: l.side,
      sz: l.quantity,
      px: l.price,
      ...(l.market === 'perp' && { reduceOnly: l.reduceOnly }),
    }) as const,
  bitget: {
    spot: (l: Leg) =>
      ({
        symbol: l.instrument,
        side: l.side,
        orderType: 'limit',
        force: 'ioc',
        price: l.price,
        size: l.quantity,
      }) as const,
    perp: (l: Leg) =>
      ({
        ...orders.bitget.spot(l),
        productType: 'USDT-FUTURES',
        marginCoin: 'USDT',
        marginMode: 'crossed',
        reduceOnly: l.reduceOnly ? 'YES' : 'NO',
      }) as const,
  },
  hyperliquid: (l: Leg) =>
    ({
      symbol: listed(l.assetId),
      size: l.quantity,
      side: l.side,
      price: l.price,
      reduceOnly: l.reduceOnly,
      timeInForce: 'IOC',
    }) as const,
  htx: {
    spot: (l: Leg) =>
      ({
        'account-id': l.accountId ?? '<HTX_SPOT_ACCOUNT_ID>',
        symbol: l.instrument,
        type: l.side === 'buy' ? 'buy-ioc' : 'sell-ioc',
        price: l.price,
        amount: l.quantity,
      }) as const,
    perp: (l: Leg) =>
      ({
        contract_code: l.instrument,
        direction: l.side,
        volume: numeric(l.quantity),
        price: l.price,
        lever_rate: 1,
        order_price_type: 'ioc',
        offset: 'both',
        reduce_only: l.reduceOnly ? 1 : 0,
      }) as const,
  },
  kraken: {
    spot: (l: Leg) =>
      ({
        pair: l.instrument,
        type: l.side,
        volume: l.quantity,
        price: l.price,
        ordertype: 'limit',
        timeinforce: 'IOC',
      }) as const,
    perp: (l: Leg) =>
      ({
        symbol: l.instrument,
        side: l.side,
        size: numeric(l.quantity),
        limitPrice: numeric(l.price),
        orderType: 'ioc',
        reduceOnly: l.reduceOnly,
      }) as const,
  },
};
export function mapLeg(exchange: Exchange, leg: Leg) {
  if (exchange === 'kucoin') leg.clientId ??= randomUUID();
  const map = orders[exchange];
  return typeof map === 'function' ? map(leg) : map[leg.market](leg);
}
