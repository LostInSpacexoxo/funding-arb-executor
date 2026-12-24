import { D, number, positive, nonnegative } from '../math.js';
import {
  check,
  type Book,
  type Broker,
  type Level,
  type Receipt,
  type Rules,
  type MarketData,
  type PerpetualData,
} from '../types.js';

export type Env = Readonly<Record<string, string | undefined>>;
export interface Venue<C> {
  env: string[];
  connect(env: Env): C;
  quote: string;
  spot(c: C, symbol: string): Promise<MarketData>;
  perp(c: C, symbol: string): Promise<PerpetualData>;
  broker(c: C, env: Env): Broker;
}
export function venue<C>(definition: Venue<C>) {
  return definition;
}
export const timeout = { timeout: 10000 };
export function field(value: unknown): string {
  check(typeof value === 'string' || typeof value === 'number', 'Missing numeric field in exchange response');
  return number(value).toFixed();
}
export const unit = (precision: unknown) => {
  const digits = number(field(precision));
  check(digits.isInteger() && digits.gte(0) && digits.lte(30), 'Invalid instrument precision');
  return new D(10).pow(digits.neg()).toFixed();
};
export function rules(
  instrument: string,
  tick: unknown,
  step: unknown,
  minSize: unknown,
  minNotional: unknown,
  multiplier: unknown = 1,
): Rules {
  return {
    instrument,
    tick: positive(field(tick)).toFixed(),
    step: positive(field(step)).toFixed(),
    minSize: nonnegative(field(minSize)).toFixed(),
    minNotional: nonnegative(field(minNotional)).toFixed(),
    multiplier: positive(field(multiplier)).toFixed(),
  };
}
type RawBook = { bids: readonly unknown[]; asks: readonly unknown[] };
export function market(raw: RawBook, rules: Rules) {
  function levels(side: keyof Book): Level[] {
    check(Array.isArray(raw[side]) && raw[side].length, 'Order book has no executable depth');
    return raw[side]
      .map((row): Level => {
        check(Array.isArray(row), 'Invalid order book level');
        return [positive(field(row[0])).toFixed(), positive(field(row[1])).times(rules.multiplier).toFixed()];
      })
      .sort((a, b) => new D(a[0]).cmp(b[0]) * (side === 'asks' ? 1 : -1));
  }
  const book = { bids: levels('bids'), asks: levels('asks') };
  return { rules, book, bbo: { bid: book.bids[0]!, ask: book.asks[0]! } };
}
export function funding(mark: unknown, index: unknown, rate: unknown, intervalHours: unknown, next: unknown) {
  const nextFundingTime = Number(field(next));
  check(Number.isSafeInteger(nextFundingTime) && nextFundingTime > 0, 'Invalid next funding timestamp');
  return {
    markPrice: positive(field(mark)).toFixed(),
    indexPrice: positive(field(index)).toFixed(),
    fundingRate: field(rate),
    intervalHours: positive(field(intervalHours)).toFixed(),
    nextFundingTime,
  };
}
export const hours = (ms: unknown) => positive(field(ms)).div(3600000).toFixed();
export function listed<T>(row: T | undefined): T {
  check(row != null, 'Requested market is unavailable');
  return row;
}
export function receipt(id: unknown, filled?: unknown): Receipt {
  check(
    (typeof id === 'string' || Number.isSafeInteger(id)) && /^[a-zA-Z0-9_-]{1,80}$/.test(String(id)),
    'Missing or invalid exchange order ID',
  );
  return {
    orderId: String(id),
    filledQuantity: filled == null ? undefined : nonnegative(field(filled)).toFixed(),
  };
}
export function numeric(value: string) {
  const result = Number(value);
  check(
    Number.isFinite(result) && new D(result).eq(value) && Math.abs(result) <= Number.MAX_SAFE_INTEGER,
    'Quantity exceeds SDK numeric precision',
  );
  return result;
}

// A full first page only gives a lower bound. Refuse new orders until capacity is known.
export function boundedPage(length: number, limit: number) {
  return length >= limit ? Number.MAX_SAFE_INTEGER : length;
}
