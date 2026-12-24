import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { createAdapters } from './adapters/index.js';
import {
  defaultJournal,
  describeRun,
  exposure,
  transaction,
  type JournalRun,
  type TrackedOrder,
  type Transaction,
} from './journal.js';
import { D, limitPrice, top, nonnegative, positive } from './math.js';
import { buildLeg, limits, planFundingArb } from './planning.js';
import {
  check,
  OrderRejected,
  type Adapters,
  type Broker,
  type Exchange,
  type PlanOptions,
  type PlannedLeg,
  type Receipt,
  type RiskLimits,
} from './types.js';

export interface WriteOptions extends RiskLimits {
  live?: boolean;
  confirmLive?: boolean;
  journal?: string;
  runId?: string;
}
export type ExecuteOptions = ((PlanOptions & { resume?: false }) | { resume: true }) & WriteOptions;

export function liveMode(o: WriteOptions) {
  check(o.live === undefined || typeof o.live === 'boolean', 'Invalid live flag');
  check(
    o.runId === undefined || (typeof o.runId === 'string' && /^[a-zA-Z0-9_-]{1,80}$/.test(o.runId)),
    'Invalid run ID',
  );
  if (o.live === true) check(o.confirmLive === true, 'Live execution requires --live and --confirm-live');
  return o.live === true;
}
type Brokers = Map<Exchange, Broker>;
async function authenticate(legs: PlannedLeg[], adapters: Adapters, accounts?: JournalRun['accounts']) {
  const brokers: Brokers = new Map();
  for (const venue of new Set(legs.map((l) => l.exchange))) {
    const adapter = adapters[venue];
    if (accounts)
      check(adapter.accountFingerprint?.() === accounts[venue], 'Journal account differs from live account');
    const broker = adapter.broker(legs.filter((l) => l.exchange === venue).map((l) => l.market));
    await broker.validate();
    brokers.set(venue, broker);
  }
  return brokers;
}
function pending(order: TrackedOrder) {
  return order.state === 'sending' || order.state === 'submitted';
}

async function recordFill(tx: Transaction, r: JournalRun, o: TrackedOrder, result: Receipt) {
  check(result.orderId === o.orderId, 'Unexpected exchange order ID');
  if (result.filledQuantity === undefined) return;
  const fill = nonnegative(result.filledQuantity);
  check(fill.lte(o.leg.quantity), 'Exchange fill exceeds submitted size');
  await tx.append(r.runId, { type: `${o.slot}_filled`, filled: fill.toFixed() });
  if (fill.lt(o.leg.quantity)) await tx.append(r.runId, { type: `${o.slot}_failed`, rejected: false });
}
async function inspect(tx: Transaction, r: JournalRun, o: TrackedOrder, brokers: Brokers) {
  for (let attempt = 0; attempt < 3 && o.state === 'submitted'; attempt++) {
    if (attempt) await delay(150 * attempt);
    let result: Receipt;
    try {
      result = await brokers.get(o.leg.exchange)!.inspect(o.leg, o.orderId!);
    } catch {
      continue;
    }
    await recordFill(tx, r, o, result);
  }
}
async function send(
  tx: Transaction,
  r: JournalRun,
  slot: TrackedOrder['slot'],
  leg: PlannedLeg,
  brokers: Brokers,
) {
  await tx.append(r.runId, { type: `${slot}_sending` });
  let result: Receipt;
  try {
    result = r.live
      ? await brokers.get(leg.exchange)!.submit(leg)
      : { orderId: 'sim-' + randomUUID(), filledQuantity: leg.quantity };
  } catch (e) {
    await tx.append(r.runId, {
      type: `${slot}_failed`,
      rejected: e instanceof OrderRejected,
      uncertain: !(e instanceof OrderRejected),
    });
    // A transport failure can occur after the matching engine has accepted the order.
    return;
  }
  await tx.append(r.runId, { type: `${slot}_submitted`, orderId: result.orderId });
  const order = r.orders.at(-1)!;
  await recordFill(tx, r, order, result);
  if (order.state === 'submitted' && r.live) await inspect(tx, r, order, brokers);
}
async function closingLeg(
  run: JournalRun,
  index: number,
  base: ReturnType<typeof exposure>,
  adapters: Adapters,
  o: RiskLimits,
) {
  const original = run.plan.legs![index]!,
    cap = limits(o);
  const s = await adapters[original.exchange].fetch(run.plan.request.symbol, [original.market]);
  const current = s[original.market];
  check(
    s.exchange === original.exchange &&
      s.symbol === run.plan.request.symbol &&
      current?.rules.instrument === original.instrument &&
      positive(current.rules.multiplier).eq(original.multiplier) &&
      current.rules.assetId === original.assetId,
    'Journal instrument changed',
  );
  const step = positive(current.rules.step).times(original.multiplier);
  const buy = original.side === 'sell';
  const touch = top(current.book, buy ? 'asks' : 'bids');
  const bound = D.max(touch, limitPrice(touch, current.rules, buy, cap.slippage));
  const chunk = D.min(base, cap.notional.div(bound));
  const rounded = chunk.div(step).floor().times(step);
  check(rounded.gt(0), 'Residual exposure is below a tradable lot or exceeds the notional budget');
  const leg = buildLeg(
    s,
    original.market,
    original.side === 'sell',
    rounded,
    cap.slippage,
    true,
    original.accountId,
  );
  check(positive(leg.riskNotional).lte(cap.notional), 'Unwind exceeds per-leg notional cap');
  return leg;
}
function capacity(tx: Transaction, r: JournalRun, needed: number, cap: number) {
  const open = [...tx.runs.values()]
    .filter((x) => x.live === r.live)
    .flatMap((x) => x.orders)
    .filter(pending).length;
  check(open + needed <= cap, 'Journal open order cap exceeded');
}
async function venueCapacity(brokers: Brokers, legs: PlannedLeg[], needed: number, cap: number) {
  if (!brokers.size) return;
  let open = 0;
  for (const leg of legs) {
    const n = await brokers.get(leg.exchange)!.countOpen(leg);
    check(Number.isSafeInteger(n) && n >= 0, 'Invalid venue open order count');
    open += n;
  }
  check(open + needed <= cap, 'Venue open order cap exceeded');
}
async function closeAmount(
  tx: Transaction,
  r: JournalRun,
  index: number,
  base: ReturnType<typeof exposure>,
  adapters: Adapters,
  brokers: Brokers,
  o: RiskLimits,
) {
  if (base.isZero()) return;
  capacity(tx, r, 1, limits(o).maxOpenOrders);
  const leg = await closingLeg(r, index, base, adapters, o);
  brokers.get(leg.exchange)?.bind?.(leg);
  await venueCapacity(brokers, [leg], 1, limits(o).maxOpenOrders);
  const planned = r.orders.at(-1);
  if (planned?.state === 'planned') {
    // Reprice a never-dispatched close only within the recorded limit and quantity.
    check(
      planned.index === index &&
        planned.leg.quantity === leg.quantity &&
        (leg.side === 'buy'
          ? new D(planned.leg.price).lte(leg.price)
          : new D(planned.leg.price).gte(leg.price)),
      'Pending unwind requires reconciliation',
    );
    await send(tx, r, 'unwind', planned.leg, brokers);
  } else {
    await tx.append(r.runId, { type: 'unwind_planned', index, leg });
    await send(tx, r, 'unwind', leg, brokers);
  }
}
async function safeguard(
  tx: Transaction,
  r: JournalRun,
  adapters: Adapters,
  brokers: Brokers,
  caps: RiskLimits,
) {
  if (r.orders.some(pending)) return;
  if (!r.safeguarding) await tx.append(r.runId, { type: 'safeguarding' });
  const a = exposure(r, 0),
    b = exposure(r, 1),
    delta = a.minus(b);
  if (!delta.isZero()) await closeAmount(tx, r, delta.gt(0) ? 0 : 1, delta.abs(), adapters, brokers, caps);
  if (!r.orders.some(pending) && exposure(r, 0).eq(exposure(r, 1)))
    await tx.append(r.runId, {
      type: 'completed',
      outcome: exposure(r, 0).isZero() ? 'flat' : 'compensated',
    });
}

// Recovery may tighten a recorded entry budget. The original maximum remains binding.
function entryLimits(recorded: PlanOptions, overrides: RiskLimits): PlanOptions {
  const request = { ...recorded };
  for (const key of [
    'maxNotionalUsd',
    'maxBreakevenHours',
    'maxDeltaImbalancePct',
    'maxSpreadBps',
    'maxSlippageBps',
  ] as const) {
    if (overrides[key] !== undefined)
      request[key] = D.min(nonnegative(overrides[key]), nonnegative(recorded[key]!)).toFixed();
  }
  if (overrides.maxOpenOrders !== undefined)
    request.maxOpenOrders = Math.min(overrides.maxOpenOrders, recorded.maxOpenOrders!);
  limits(request);
  return request;
}
export async function executeFundingArb(o: ExecuteOptions, adapters = createAdapters()) {
  const live = liveMode(o);
  return transaction(o.journal ?? defaultJournal, async (tx) => {
    let r: JournalRun,
      brokers: Brokers = new Map();
    if (o.resume) {
      const existing = o.runId ? tx.runs.get(o.runId) : [...tx.runs.values()].at(-1);
      check(existing, 'No matching run to resume');
      r = existing;
      if (r.live && !live) return describeRun(r);
      check(r.live === live, 'Cannot promote a simulated run to live');
      if (r.outcome || r.closing || (live && r.orders.some((x) => x.state === 'sending')))
        return describeRun(r);
      if (live) brokers = await authenticate(r.plan.legs ?? [], adapters, r.accounts);
      for (const order of r.orders.filter(pending)) {
        if (live) await inspect(tx, r, order, brokers);
        else {
          const orderId = order.orderId ?? 'sim-' + randomUUID();
          if (order.state === 'sending')
            await tx.append(r.runId, { type: `${order.slot}_submitted`, orderId });
          await recordFill(tx, r, order, { orderId, filledQuantity: order.leg.quantity });
        }
      }
    } else {
      const id = o.runId ?? randomUUID();
      check(!tx.runs.has(id), 'Run already exists. Use --resume');
      const plan = await planFundingArb(o, adapters);
      const venues = [plan.request.longExchange, plan.request.shortExchange];
      if (live && plan.allowed && plan.legs) {
        brokers = await authenticate(plan.legs, adapters);
        for (const leg of plan.legs) brokers.get(leg.exchange)?.bind?.(leg);
      }
      const accounts = live
        ? Object.fromEntries(venues.map((v) => [v, adapters[v].accountFingerprint?.()]))
        : {};
      await tx.append(id, { type: 'plan', plan, live, accounts });
      r = tx.runs.get(id)!;
    }
    const request = entryLimits(r.plan.request, o);
    if (r.safeguarding) {
      await safeguard(tx, r, adapters, brokers, request);
      return describeRun(r);
    }
    const legs = r.plan.legs;
    if (!r.plan.allowed || !legs) {
      await tx.append(r.runId, { type: 'completed', outcome: 'denied' });
      return describeRun(r);
    }
    for (const [index, slot] of (['leg1', 'leg2'] as const).entries()) {
      if (r.orders.some(pending)) return describeRun(r);
      const existing = r.orders.find((x) => x.slot === slot);
      const leg = legs[index]!;
      if (!existing) {
        if (o.resume) {
          const fresh = await planFundingArb(request, adapters);
          const updated = fresh.legs?.[index];
          if (
            !fresh.allowed ||
            !updated ||
            updated.instrument !== leg.instrument ||
            updated.price !== leg.price ||
            updated.baseQuantity !== leg.baseQuantity ||
            updated.multiplier !== leg.multiplier ||
            updated.assetId !== leg.assetId
          ) {
            if (index === 1) await safeguard(tx, r, adapters, brokers, request);
            return describeRun(r);
          }
        }
        try {
          const cap = limits(request).maxOpenOrders;
          capacity(tx, r, 2 - index, cap);
          await venueCapacity(brokers, legs, 2 - index, cap);
        } catch (e) {
          if (index === 1) await safeguard(tx, r, adapters, brokers, request);
          throw e;
        }
        await send(tx, r, slot, leg, brokers);
      }
      const result = r.orders.find((x) => x.slot === slot)!;
      if (pending(result)) return describeRun(r);
      if (!new D(result.filled ?? 0).eq(leg.quantity)) {
        await safeguard(tx, r, adapters, brokers, request);
        return describeRun(r);
      }
    }
    await tx.append(r.runId, { type: 'completed', outcome: 'hedged' });
    return describeRun(r);
  });
}

function selected(tx: Transaction, o: WriteOptions) {
  const rows = o.runId ? [tx.runs.get(o.runId)] : [...tx.runs.values()];
  check(
    rows.every((r): r is JournalRun => !!r),
    'Unknown journal run',
  );
  return rows.filter((r) => !o.live || r.live);
}
async function reconcile(tx: Transaction, r: JournalRun, adapters: Adapters) {
  const brokers = await authenticate(
    r.orders.map((o) => o.leg),
    adapters,
    r.accounts,
  );
  for (const order of r.orders) if (order.state === 'submitted') await inspect(tx, r, order, brokers);
  return brokers;
}
export async function unwindFundingArb(o: WriteOptions = {}, adapters = createAdapters()) {
  const live = liveMode(o);
  return transaction(o.journal ?? defaultJournal, async (tx) => {
    const results = [];
    for (const r of selected(tx, o)) {
      const proposed: PlannedLeg[] = [];
      const caps = { ...r.plan.request, ...o };
      const brokers = live ? await reconcile(tx, r, adapters) : new Map<Exchange, Broker>();
      if (!r.orders.some(pending)) {
        if (live && !r.closing && r.orders.length) await tx.append(r.runId, { type: 'closing' });
        let projectedLong = exposure(r, 0);
        for (const index of [0, 1]) {
          const base =
            index === 0
              ? exposure(r, 0)
              : D.max(0, exposure(r, 1).minus(live ? exposure(r, 0) : projectedLong));
          if (base.lte(0)) continue;
          if (live) {
            await closeAmount(tx, r, index, base, adapters, brokers, caps);
            if (r.orders.some(pending)) break;
          } else {
            const leg = await closingLeg(r, index, base, adapters, caps);
            proposed.push(leg);
            if (index === 0) projectedLong = projectedLong.minus(leg.baseQuantity);
          }
        }
        if (
          live &&
          r.orders.length &&
          !r.orders.some(pending) &&
          [0, 1].every((i) => exposure(r, i).isZero()) &&
          r.outcome !== 'flat'
        )
          await tx.append(r.runId, { type: 'completed', outcome: 'flat' });
      }
      results.push({ run: describeRun(r), proposed });
    }
    return results;
  });
}
export async function cancelJournalOrders(o: WriteOptions = {}, adapters = createAdapters()) {
  const live = liveMode(o);
  return transaction(o.journal ?? defaultJournal, async (tx) => {
    const results = [];
    for (const r of selected(tx, o)) {
      const brokers = live ? await reconcile(tx, r, adapters) : new Map<Exchange, Broker>();
      const candidates = r.orders.filter(
        (x) => x.state === 'submitted' && x.orderId && x.cancellation !== 'acknowledged',
      );
      if (live && candidates.length && !r.closing) await tx.append(r.runId, { type: 'closing' });
      for (const order of live ? candidates : []) {
        const sequence = r.orders.indexOf(order);
        await tx.append(r.runId, { type: 'cancel_requested', sequence });
        await brokers.get(order.leg.exchange)!.cancel(order.leg, order.orderId!);
        await tx.append(r.runId, { type: 'cancel_acknowledged', sequence });
        await inspect(tx, r, order, brokers);
      }
      results.push({ run: describeRun(r), orderIds: candidates.map((o) => o.orderId!) });
    }
    return results;
  });
}
