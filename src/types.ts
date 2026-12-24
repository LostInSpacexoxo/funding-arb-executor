export const exchanges = [
  'gateio',
  'kucoin',
  'kraken',
  'htx',
  'hyperliquid',
  'binance',
  'bybit',
  'okx',
  'bitget',
] as const;
export type Exchange = (typeof exchanges)[number];
export type Market = 'spot' | 'perp';
export type Level = [price: string, baseSize: string];
export interface Book {
  bids: Level[];
  asks: Level[];
}
export interface Rules {
  instrument: string;
  tick: string;
  step: string;
  multiplier: string;
  minSize: string;
  minNotional: string;
  significantFigures?: number;
  assetId?: number;
}
export interface MarketData {
  book: Book;
  rules: Rules;
  bbo: { bid: Level; ask: Level };
}
export interface PerpetualData {
  perp: MarketData;
  markPrice: string;
  indexPrice: string;
  fundingRate: string;
  intervalHours: string;
  nextFundingTime: number;
}
export interface Snapshot extends Partial<PerpetualData> {
  exchange: Exchange;
  symbol: string;
  quote: string;
  spot?: MarketData;
  errors?: { market: Market; message: string }[];
}
export interface Leg {
  accountId?: string | number;
  clientId?: string;
  market: Market;
  instrument: string;
  assetId?: number;
  side: 'buy' | 'sell';
  quantity: string;
  baseQuantity: string;
  price: string;
  estimatedPrice: string;
  riskNotional: string;
  timeInForce: 'IOC';
  reduceOnly: boolean;
}
export interface Receipt {
  orderId: string;
  filledQuantity?: string;
}
export interface Broker {
  countOpen(leg: Leg): Promise<number>;
  validate(markets?: readonly Market[]): Promise<void>;
  bind?(leg: PlannedLeg): void;
  submit(leg: Leg): Promise<Receipt>;
  inspect(leg: Leg, orderId: string): Promise<Receipt>;
  cancel(leg: Leg, orderId: string): Promise<void>;
}
export interface Adapter {
  accountFingerprint?(): string;
  exchange: Exchange;
  fetch(symbol: string, markets?: readonly Market[]): Promise<Snapshot>;
  spotAccountId?: string;
  broker(markets?: readonly Market[]): Broker;
}
export type Adapters = Record<Exchange, Adapter>;

/** Only errors constructed with fixed, public messages may cross an SDK boundary. */
export class ScannerError extends Error {}
export function check(value: unknown, message: string): asserts value {
  if (!value) throw new ScannerError(message);
}
export function safeMessage(error: unknown, fallback = 'Exchange request failed'): string {
  return error instanceof ScannerError ? error.message : fallback;
}

/** A definitive venue rejection before acceptance. */
export class OrderRejected extends ScannerError {
  constructor() {
    super('Order rejected by venue');
  }
}

export type Numeric = number | string;
export type Strategy = 'spot-perp' | 'perp-perp';
export interface Assumptions {
  notionalUsd?: Numeric;
  makerFeeBps?: Numeric;
  takerFeeBps?: Numeric;
}
export interface RiskLimits {
  maxNotionalUsd?: Numeric;
  maxOpenOrders?: number;
  maxSlippageBps?: Numeric;
  maxSpreadBps?: Numeric;
  maxDeltaImbalancePct?: Numeric;
  maxBreakevenHours?: Numeric;
}
export interface ScanOptions extends Assumptions {
  exchanges?: readonly Exchange[];
  symbol?: string;
  feeMode?: 'maker' | 'taker';
}
export interface PlanOptions extends Assumptions, RiskLimits {
  symbol: string;
  strategy: Strategy;
  longExchange: Exchange;
  shortExchange: Exchange;
}
export interface Metrics {
  fundingSpread8h: string;
  aprPct: string;
  basisBps: string;
  roundTripFeeBps: string;
  builderFeeAllowanceBps: string;
  entrySlippageBps: string;
  exitSlippageBps: string;
  breakevenPeriods: string | null;
  breakevenHours: string | null;
}
export interface Opportunity extends Metrics {
  longExchange: Exchange;
  shortExchange: Exchange;
  strategy: Strategy;
  symbol: string;
}
export interface PlannedLeg extends Leg {
  rules: Rules;
  exchange: Exchange;
  multiplier: string;
  payload: Record<string, unknown>;
}
export interface ArbPlan {
  request: PlanOptions;
  legs: [PlannedLeg, PlannedLeg] | null;
  metrics: Metrics | null;
  deltaImbalancePct: string | null;
  allowed: boolean;
  reasons: string[];
  warnings: string[];
}
