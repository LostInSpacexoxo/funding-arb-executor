import { createHash } from 'node:crypto';
import { binance } from './binance.js';
import { bitget } from './bitget.js';
import { bybit } from './bybit.js';
import { gateio } from './gateio.js';
import { htx } from './htx.js';
import { hyperliquid } from './hyperliquid.js';
import { kraken } from './kraken.js';
import { kucoin } from './kucoin.js';
import { okx } from './okx.js';
import {
  check,
  OrderRejected,
  safeMessage,
  ScannerError,
  type Snapshot,
  type Adapter,
  type Adapters,
  type Exchange,
} from '../types.js';
import type { Env, Venue } from './shared.js';

const venues = { binance, bitget, bybit, gateio, htx, hyperliquid, kraken, kucoin, okx };
type ClientStub<T> = {
  [K in keyof T]?: T[K] extends (...args: never[]) => unknown ? T[K] : ClientStub<T[K]>;
};
export type SDKClients = { [K in Exchange]?: ClientStub<ReturnType<(typeof venues)[K]['connect']>> };
const tracing = () =>
  ['BITGETTRACE', 'GATETRACE', 'HTXTRACE', 'KRAKENTRACE', 'KUCOINTRACE', 'BYBITTRACE'].some(
    (k) => process.env[k],
  );
const traceInterceptorsInstalled = tracing();
function publicError(e: unknown) {
  const err = e as { status?: number; statusCode?: number; response?: { status?: number } } | null;
  switch (err?.status ?? err?.statusCode ?? err?.response?.status) {
    case 429:
      return 'Exchange rate limit reached';
    case 403:
    case 451:
      return 'Exchange denied public access';
    case 404:
      return 'Market or endpoint unavailable';
    default:
      return safeMessage(e, 'Market data request failed or market not listed');
  }
}
export function baseSymbol(value: string) {
  check(typeof value === 'string' && /^[a-z0-9]{1,24}$/i.test(value), 'Invalid base symbol');
  return value.toUpperCase();
}
function adapter<C>(exchange: Exchange, v: Venue<C>, stub: ClientStub<C> | undefined, env: Env): Adapter {
  // A test stub need only implement the SDK calls exercised by its caller.
  const client = stub as C | undefined;
  let publicClient = client;
  return {
    exchange,
    get spotAccountId() {
      const account = exchange === 'htx' ? env.HTX_SPOT_ACCOUNT_ID : undefined;
      return account && /^\d+$/.test(account) ? account : undefined;
    },
    accountFingerprint() {
      const fields = v.env.filter((k) => k.endsWith('API_KEY') || k.endsWith('ACCOUNT_ADDRESS'));
      return createHash('sha256')
        .update(JSON.stringify([exchange, ...fields.map((k) => env[k])]))
        .digest('hex');
    },
    async fetch(input, markets = ['spot', 'perp']) {
      const symbol = baseSymbol(input);
      const result: Snapshot = { symbol, exchange, quote: v.quote, errors: [] };
      try {
        publicClient ??= v.connect({});
        const c = publicClient;
        await Promise.all(
          markets.map(async (m) => {
            try {
              if (m === 'spot') result.spot = await v.spot(c, symbol);
              else Object.assign(result, await v.perp(c, symbol));
            } catch (e) {
              result.errors!.push({ market: m, message: publicError(e) });
            }
          }),
        );
        check(result.spot || result.perp, result.errors?.[0]?.message ?? 'Market data unavailable');
        return result;
      } catch (e) {
        throw new ScannerError(publicError(e));
      }
    },
    broker(markets = ['spot', 'perp']) {
      check(!traceInterceptorsInstalled && !tracing(), 'Disable SDK request tracing before live use');
      check(
        v.env
          .filter((k) => exchange !== 'kraken' || markets.includes(k.includes('_SPOT_') ? 'spot' : 'perp'))
          .every((k) => env[k]?.trim()),
        'Missing live credentials for ' + exchange,
      );
      try {
        const raw = v.broker(client ?? v.connect(env), env);
        return {
          bind: raw.bind?.bind(raw),
          async countOpen(leg) {
            try {
              return await raw.countOpen(leg);
            } catch {
              throw new ScannerError('Open order count unavailable');
            }
          },
          async validate() {
            try {
              await raw.validate(markets);
            } catch {
              throw new ScannerError('Credential validation failed');
            }
          },
          async submit(leg) {
            try {
              return await raw.submit(leg);
            } catch (e) {
              if (e instanceof OrderRejected || definiteRejection(exchange, e)) throw new OrderRejected();
              throw new ScannerError('Order submission unconfirmed');
            }
          },
          async inspect(leg, orderId) {
            try {
              return await raw.inspect(leg, orderId);
            } catch {
              throw new ScannerError('Order status unavailable');
            }
          },
          async cancel(leg, orderId) {
            try {
              await raw.cancel(leg, orderId);
            } catch {
              throw new ScannerError('Cancellation unconfirmed');
            }
          },
        };
      } catch {
        throw new ScannerError('Invalid exchange credentials');
      }
    },
  };
}
export function createAdapters({
  clients = {},
  env = process.env,
}: { clients?: SDKClients; env?: Env } = {}): Adapters {
  return {
    binance: adapter('binance', binance, clients.binance, env),
    bitget: adapter('bitget', bitget, clients.bitget, env),
    bybit: adapter('bybit', bybit, clients.bybit, env),
    gateio: adapter('gateio', gateio, clients.gateio, env),
    htx: adapter('htx', htx, clients.htx, env),
    hyperliquid: adapter('hyperliquid', hyperliquid, clients.hyperliquid, env),
    kraken: adapter('kraken', kraken, clients.kraken, env),
    kucoin: adapter('kucoin', kucoin, clients.kucoin, env),
    okx: adapter('okx', okx, clients.okx, env),
  };
}

// Only explicit order errors prove that the venue did not accept the order.
function definiteRejection(exchange: Exchange, error: unknown) {
  type ApiError = {
    code?: string | number;
    label?: string;
    retCode?: number;
    err_code?: number;
    'err-code'?: string;
    data?: { sCode?: string }[];
    error?: string[];
  };
  const err = error as (ApiError & { body?: ApiError }) | null;
  const body = err?.body ?? err;
  if (
    exchange === 'kraken' &&
    Array.isArray(body?.error) &&
    body.error.some((v) => typeof v === 'string' && v.startsWith('EOrder:'))
  )
    return true;
  const code = String(
    body?.data?.[0]?.sCode ??
      body?.label ??
      body?.retCode ??
      body?.['err-code'] ??
      body?.err_code ??
      body?.code,
  );
  const rejected: Record<Exchange, readonly string[]> = {
    binance: ['-2010', '-2019', '-1013', '-1111', '-2022'],
    bybit: ['110007', '110004', '110017', '170131'],
    okx: ['51008', '51020', '51121'],
    kucoin: ['200004', '300003', '300016'],
    gateio: ['BALANCE_NOT_ENOUGH', 'INSUFFICIENT_AVAILABLE'],
    bitget: ['40762', '43012'],
    htx: ['account-frozen-balance-insufficient-error', '1047'],
    kraken: [],
    hyperliquid: [],
  };
  return rejected[exchange].includes(code);
}
