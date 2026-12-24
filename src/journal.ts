import { open } from 'node:fs/promises';
import { dirname } from 'node:path';
import locks from 'fs-native-extensions';
import { D, nonnegative, positive } from './math.js';
import { check, exchanges, ScannerError, type ArbPlan, type Exchange, type PlannedLeg } from './types.js';

export const defaultJournal = '.funding-arb-journal.jsonl';
type Slot = 'leg1' | 'leg2' | 'unwind';
type Event =
  | { type: 'plan'; plan: ArbPlan; live: boolean; accounts: Partial<Record<Exchange, string>> }
  | { type: 'unwind_planned'; index: number; leg: PlannedLeg }
  | { type: 'leg1_sending' | 'leg2_sending' | 'unwind_sending' }
  | { type: 'leg1_submitted' | 'leg2_submitted' | 'unwind_submitted'; orderId: string }
  | { type: 'leg1_filled' | 'leg2_filled' | 'unwind_filled'; filled: string }
  | { type: 'leg1_failed' | 'leg2_failed' | 'unwind_failed'; rejected: boolean; uncertain?: boolean }
  | { type: 'cancel_requested' | 'cancel_acknowledged'; sequence: number }
  | { type: 'completed'; outcome: 'hedged' | 'flat' | 'compensated' | 'denied' }
  | { type: 'closing' | 'safeguarding' };
export interface TrackedOrder {
  slot: Slot;
  index: number;
  leg: PlannedLeg;
  state: 'planned' | 'sending' | 'submitted' | 'terminal' | 'rejected';
  orderId?: string;
  filled?: string;
  cancellation?: 'requested' | 'acknowledged';
}
export interface JournalRun {
  runId: string;
  live: boolean;
  accounts: Partial<Record<Exchange, string>>;
  plan: ArbPlan;
  createdAt: string;
  lastEvent: Event['type'];
  orders: TrackedOrder[];
  outcome?: 'hedged' | 'flat' | 'compensated' | 'denied';
  closing: boolean;
  safeguarding: boolean;
}
type Entry = Event & { v: 1; at: string; runId: string };
const pending = (o: TrackedOrder) => o.state === 'sending' || o.state === 'submitted';
export function exposure(run: JournalRun, index: number) {
  return run.orders
    .filter((o) => o.index === index)
    .reduce(
      (sum, o) =>
        sum.plus(new D(o.filled ?? '0').times(o.leg.multiplier).times(o.slot === 'unwind' ? -1 : 1)),
      new D(0),
    );
}
export interface RunStatus extends JournalRun {
  netDelta: string | null;
  openOrders: number;
  orderIds: string[];
}
export function describeRun(run: JournalRun): RunStatus {
  const unknown = run.orders.some(pending);
  return {
    ...run,
    netDelta: unknown ? null : exposure(run, 0).minus(exposure(run, 1)).toFixed(),
    openOrders: run.orders.filter(pending).length,
    orderIds: run.orders.flatMap((o) => (o.orderId ? [o.orderId] : [])),
  };
}
function validLeg(leg: PlannedLeg) {
  check(
    exchanges.includes(leg.exchange) &&
      ['spot', 'perp'].includes(leg.market) &&
      ['buy', 'sell'].includes(leg.side) &&
      leg.instrument &&
      positive(leg.quantity).times(positive(leg.multiplier)).eq(leg.baseQuantity) &&
      positive(leg.price).gt(0),
    'Invalid journal leg',
  );
}
function apply(runs: Map<string, JournalRun>, e: Entry) {
  check(
    e.v === 1 && /^[a-zA-Z0-9_-]{1,80}$/.test(e.runId) && Number.isFinite(Date.parse(e.at)),
    'Invalid journal record',
  );
  if (e.type === 'plan') {
    check(
      !runs.has(e.runId) && typeof e.live === 'boolean' && typeof e.plan.allowed === 'boolean',
      'Invalid journal plan',
    );
    e.plan.legs?.forEach(validLeg);
    runs.set(e.runId, {
      runId: e.runId,
      live: e.live,
      accounts: e.accounts,
      plan: e.plan,
      createdAt: e.at,
      orders: [],
      closing: false,
      safeguarding: false,
      lastEvent: 'plan',
    });
    return;
  }
  const r = runs.get(e.runId);
  check(r, 'Unknown journal run');
  r.lastEvent = e.type;
  if (e.type === 'completed') {
    r.outcome = e.outcome;
    return;
  }
  if (e.type === 'safeguarding') {
    r.safeguarding = true;
    return;
  }
  if (e.type === 'closing') {
    r.closing = true;
    delete r.outcome;
    return;
  }
  if (e.type === 'cancel_requested' || e.type === 'cancel_acknowledged') {
    const o = r.orders[e.sequence];
    check(o?.state === 'submitted', 'Invalid cancel transition');
    o.cancellation = e.type === 'cancel_requested' ? 'requested' : 'acknowledged';
    return;
  }
  const index = e.type.startsWith('leg2_') ? 1 : 0;
  const slot = e.type.startsWith('unwind_') ? 'unwind' : index === 0 ? 'leg1' : 'leg2';
  let order = r.orders.filter((o) => o.slot === slot).at(-1);
  switch (e.type) {
    case 'unwind_planned': {
      const original = r.plan.legs?.[e.index];
      check(original && !r.orders.some(pending), 'Unresolved journal order');
      validLeg(e.leg);
      check(
        e.leg.exchange === original.exchange &&
          e.leg.instrument === original.instrument &&
          e.leg.market === original.market &&
          e.leg.side !== original.side &&
          e.leg.reduceOnly === (e.leg.market === 'perp') &&
          new D(e.leg.baseQuantity).lte(exposure(r, e.index)),
        'Unwind exceeds journal inventory',
      );
      r.orders.push({ index: e.index, slot: 'unwind', leg: e.leg, state: 'planned' });
      return;
    }
    case 'leg1_sending':
    case 'leg2_sending':
      check(!order && !r.closing && r.plan.allowed && r.plan.legs, 'Invalid submission transition');
      order = { index, slot, leg: r.plan.legs[index], state: 'sending' };
      r.orders.push(order);
      return;
    case 'unwind_sending':
      check(order?.state === 'planned', 'Invalid unwind transition');
      order.state = 'sending';
      return;
    case 'leg1_submitted':
    case 'leg2_submitted':
    case 'unwind_submitted':
      check(
        order?.state === 'sending' &&
          typeof e.orderId === 'string' &&
          /^[a-zA-Z0-9_-]{1,80}$/.test(e.orderId),
        'Invalid order receipt',
      );
      order.state = 'submitted';
      order.orderId = e.orderId;
      return;
    case 'leg1_filled':
    case 'leg2_filled':
    case 'unwind_filled':
      check(
        order?.state === 'submitted' && nonnegative(e.filled).lte(order.leg.quantity),
        'Invalid terminal fill',
      );
      order.state = 'terminal';
      order.filled = e.filled;
      return;
    case 'leg1_failed':
    case 'leg2_failed':
    case 'unwind_failed':
      check(
        order && (e.rejected || e.uncertain ? order.state === 'sending' : order.state === 'terminal'),
        'Invalid order failure',
      );
      if (e.rejected) {
        order.state = 'rejected';
        order.filled = '0';
      }
      return;
    default:
      throw new ScannerError('Unknown journal event');
  }
}
export interface Transaction {
  runs: Map<string, JournalRun>;
  append(runId: string, event: Event): Promise<void>;
}
export async function transaction<T>(path: string, work: (tx: Transaction) => Promise<T>) {
  const file = await open(path, 'a+', 0o600);
  try {
    check(locks.tryLock(file.fd), 'Journal is busy');
    if (process.platform !== 'win32') {
      const parent = await open(dirname(path), 'r');
      try {
        await parent.sync();
      } finally {
        await parent.close();
      }
    }
    const runs = new Map<string, JournalRun>(),
      buffer = await file.readFile(),
      end = buffer.lastIndexOf(10) + 1;
    try {
      for (const line of buffer.subarray(0, end).toString().split('\n').slice(0, -1))
        apply(runs, JSON.parse(line));
    } catch {
      throw new ScannerError('Journal contains a corrupt record');
    }
    // A dispatch can only follow an fsynced, newline-terminated intent.
    if (end < buffer.length) {
      await file.truncate(end);
      await file.sync();
    }
    return await work({
      runs,
      async append(runId, event) {
        const entry: Entry = { ...event, runId, at: new Date().toISOString(), v: 1 };
        apply(runs, entry);
        await file.appendFile(JSON.stringify(entry) + '\n');
        await file.sync();
      },
    });
  } finally {
    await file.close();
  }
}
export async function readJournal(path = defaultJournal) {
  return transaction(path, async (tx) => [...tx.runs.values()].map(describeRun));
}
