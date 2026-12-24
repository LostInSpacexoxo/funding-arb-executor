import { Decimal } from 'decimal.js';
import { check, type Book, type Rules } from './types.js';
export const D = Decimal.clone({ precision: 60, rounding: Decimal.ROUND_HALF_EVEN });
type Num = Decimal.Value;
export function number(value: Num): Decimal {
  check(
    typeof value === 'number' || typeof value === 'string' || Decimal.isDecimal(value),
    'Missing numeric value',
  );
  check(
    Decimal.isDecimal(value) || /^-?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(String(value)),
    'Invalid numeric value',
  );
  const n = new D(value);
  check(n.isFinite() && Math.abs(n.e) <= 100 && n.sd() <= 60, 'Numeric value out of range');
  return n;
}
export function positive(value: Num) {
  const n = number(value);
  check(n.gt(0), 'Expected a positive value');
  return n;
}
export function nonnegative(value: Num) {
  const n = number(value);
  check(n.gte(0), 'Expected a nonnegative value');
  return n;
}
export function top(book: Book, side: 'bids' | 'asks') {
  check(book[side].length, 'Order book is empty');
  return positive(book[side][0]![0]);
}
export function limitPrice(ref: Decimal, rules: Rules, buy: boolean, protection: Decimal) {
  const bound = ref.times(new D(1).plus(protection.times(buy ? 1 : -1).div(10000)));
  let tick = positive(rules.tick);
  if (rules.significantFigures) {
    tick = D.max(tick, D.min(1, new D(10).pow(bound.e - rules.significantFigures + 1)));
  }
  const units = bound.div(tick);
  const price = (buy ? units.floor() : units.ceil()).times(tick);
  check(buy ? price.gte(ref) : price.lte(ref), 'Protection leaves no executable tick');
  return price;
}
// A lot-count ratio of perpStep / spotStep produces an exact hedge. Walk the
// Stern-Brocot bounds in integer multiples until their mediant exceeds either
// lot budget. Every closer fraction then exceeds a budget too.
export function matchLots(target: Decimal, spotStep: Decimal, perpStep: Decimal): [Decimal, Decimal] {
  const scale = new D(10).pow(Math.max(spotStep.dp(), perpStep.dp()));
  const spotUnits = BigInt(spotStep.times(scale).toFixed(0));
  const perpUnits = BigInt(perpStep.times(scale).toFixed(0));
  const spotMax = BigInt(target.div(spotStep).floor().toFixed(0));
  const perpMax = BigInt(target.div(perpStep).floor().toFixed(0));
  check(spotMax > 0n && perpMax > 0n, 'Quantity below instrument minimum');
  type Pair = [spotLots: bigint, perpLots: bigint];
  const gap = ([s, p]: Pair) => perpUnits * p - spotUnits * s;
  const min = (a: bigint, b: bigint) => (a < b ? a : b);
  function room([s, p]: Pair, [ds, dp]: Pair) {
    if (!ds) return (perpMax - p) / dp;
    if (!dp) return (spotMax - s) / ds;
    return min((spotMax - s) / ds, (perpMax - p) / dp);
  }
  let lower: Pair = [0n, 1n],
    upper: Pair = [1n, 0n];
  let candidates: Pair[] = [lower, upper];
  while (lower[0] + upper[0] <= spotMax && lower[1] + upper[1] <= perpMax) {
    const mid: Pair = [lower[0] + upper[0], lower[1] + upper[1]];
    const sign = gap(mid);
    if (!sign) {
      candidates = [mid];
      break;
    }
    const [bound, other] = sign > 0n ? [lower, upper] : [upper, lower];
    const jumps = min(-gap(bound) / gap(other), room(bound, other));
    bound[0] += jumps * other[0];
    bound[1] += jumps * other[1];
    if (!gap(bound)) {
      candidates = [bound];
      break;
    }
  }
  let best: [Decimal, Decimal] = [new D(0), new D(0)];
  let error = new D(1);
  for (const [s, p] of candidates) {
    if (!s || !p) continue;
    const k = min(spotMax / s, perpMax / p);
    const spot = spotStep.times((k * s).toString()),
      perp = perpStep.times((k * p).toString());
    const mismatch = spot.minus(perp).abs().div(D.max(spot, perp));
    if (mismatch.lt(error) || (mismatch.eq(error) && spot.plus(perp).gt(best[0].plus(best[1])))) {
      best = [spot, perp];
      error = mismatch;
    }
  }
  return best;
}
