import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, appendFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  executeFundingArb,
  unwindFundingArb,
  cancelJournalOrders,
  readJournal,
  OrderRejected,
} from '../dist/index.js';
import { adapters, request } from './fixtures.mjs';

async function setup(t, respond, overrides = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'funding-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const calls = [],
    journal = join(dir, 'journal'),
    options = { ...request, journal, runId: 'trial', live: true, confirmLive: true };
  const venues = adapters({
    broker: (exchange) => ({
      validate: async () => {},
      countOpen: async () => 0,
      async submit(l) {
        calls.push([exchange, l]);
        return respond?.(l, calls.length) ?? { orderId: String(calls.length), filledQuantity: l.quantity };
      },
      async inspect() {
        throw Error('offline');
      },
      ...overrides,
    }),
  });
  const events = async () =>
    (await readFile(journal, 'utf8'))
      .trimEnd()
      .split('\n')
      .map((s) => JSON.parse(s));
  return { venues, options, calls, journal, events };
}
test('dry default, two live flags and journal-only close previews', async (t) => {
  const { venues, options, journal, calls } = await setup(t);
  await assert.rejects(executeFundingArb({ ...options, confirmLive: false }, venues), /confirm-live/);
  const r = await executeFundingArb({ ...options, live: false }, venues);
  assert.equal(r.live, false);
  assert.equal(r.netDelta, '0');
  assert.equal(r.outcome, 'hedged');
  assert.equal((await unwindFundingArb({ journal }, venues))[0].proposed.length, 2);
  assert.equal((await cancelJournalOrders({ journal }, venues))[0].orderIds.length, 0);
  assert.deepEqual(calls, []);
  await assert.rejects(executeFundingArb({ ...options, resume: true }, venues), /simulated/);
});
for (const partial of [false, true])
  test('compensates ' + (partial ? 'terminal partial fill' : 'definite rejection'), async (t) => {
    const { venues, options, calls, events } = await setup(t, (leg, n) => {
      if (n === 2) {
        if (!partial) throw new OrderRejected();
        return { orderId: 'short', filledQuantity: '2' };
      }
    });
    const r = await executeFundingArb({ ...options, strategy: 'perp-perp' }, venues);
    assert.equal(r.netDelta, '0');
    assert.equal(r.outcome, partial ? 'compensated' : 'flat');
    assert.equal(calls.length, 3);
    assert.equal(calls[2][1].side, 'sell');
    assert.equal(calls[2][1].reduceOnly, true);
    assert.equal(calls[2][1].quantity, partial ? '5' : '7');
    assert.ok((await events()).some((e) => e.type === 'leg2_failed'));
    await executeFundingArb({ ...options, resume: true }, venues);
    assert.equal(calls.length, 3);
  });
test('unknown acceptance pauses without replay or speculative unwind', async (t) => {
  const marker = randomUUID();
  const { venues, options, calls, journal } = await setup(t, (_l, n) => {
    if (n === 2) throw Error(marker);
  });
  const r = await executeFundingArb(options, venues);
  assert.equal(r.netDelta, null);
  await appendFile(journal, '{"torn"');
  assert.equal((await readJournal(journal))[0].openOrders, 1);
  await executeFundingArb({ ...options, resume: true }, venues);
  assert.equal(calls.length, 2);
  assert.ok(!(await readFile(journal, 'utf8')).includes(marker));
});
test('resume an acknowledged leg by ID and submit only the unsent leg', async (t) => {
  let ready = false;
  const { venues, options, calls } = await setup(t, (l, n) => (n === 1 ? { orderId: 'first' } : undefined), {
    async inspect(l, id) {
      assert.equal(id, 'first');
      return { orderId: id, filledQuantity: ready ? l.quantity : undefined };
    },
  });
  assert.equal((await executeFundingArb(options, venues)).netDelta, null);
  ready = true;
  const r = await executeFundingArb({ ...options, resume: true }, venues);
  assert.equal(r.outcome, 'hedged');
  assert.equal(calls.length, 2);
  const [unwound] = await unwindFundingArb(options, venues);
  assert.equal(unwound.run.outcome, 'flat');
  assert.equal(calls.length, 4);
  await unwindFundingArb(options, venues);
  assert.equal(calls.length, 4);
});
test('tracked cancel waits for final cumulative fill, then unwinds only that fill', async (t) => {
  let canceled = false;
  const { venues, options, calls } = await setup(
    t,
    (_l, n) => (n === 1 ? { orderId: 'tracked' } : undefined),
    {
      async inspect(_l, id) {
        return { orderId: id, filledQuantity: canceled ? '0.2' : undefined };
      },
      async cancel(_l, id) {
        assert.equal(id, 'tracked');
        canceled = true;
      },
    },
  );
  await executeFundingArb(options, venues);
  await cancelJournalOrders(options, venues);
  await unwindFundingArb(options, venues);
  assert.equal(calls.length, 2);
  assert.equal(calls.at(-1)[1].quantity, '0.2');
});
test('denied plan and corrupt complete record fail closed', async (t) => {
  const { venues, options, calls, journal } = await setup(t);
  assert.equal((await executeFundingArb({ ...options, maxNotionalUsd: 10 }, venues)).outcome, 'denied');
  assert.deepEqual(calls, []);
  await writeFile(journal, '{"v":99}\n');
  await assert.rejects(readJournal(journal), /corrupt/);
});

test('partial first leg is closed before any short is attempted', async (t) => {
  const { venues, options, calls } = await setup(t, (_l, n) =>
    n === 1 ? { orderId: 'part', filledQuantity: '0.3' } : undefined,
  );
  const r = await executeFundingArb(options, venues);
  assert.equal(r.outcome, 'flat');
  assert.equal(calls.length, 2);
  assert.equal(calls[1][0], 'gateio');
  assert.equal(calls[1][1].quantity, '0.3');
});
test('open order cap includes outstanding venue orders before placing either leg', async (t) => {
  const { venues, options, calls } = await setup(t, undefined, {
    async countOpen() {
      return 2;
    },
  });
  await assert.rejects(executeFundingArb(options, venues), /open order cap/);
  assert.equal(calls.length, 0);
});
test('concurrent submissions cannot share a journal dispatch window', async (t) => {
  const { venues, options, calls } = await setup(t);
  const r = await Promise.allSettled([
    executeFundingArb(options, venues),
    executeFundingArb(options, venues),
  ]);
  assert.equal(r.filter((x) => x.status === 'fulfilled').length, 1);
  assert.equal(calls.length, 2);
});

test('resumes an interrupted simulation without opening a private client', async (t) => {
  const { venues, options, events, journal, calls } = await setup(t);
  await executeFundingArb({ ...options, live: false }, venues);
  const rows = await events();
  await writeFile(
    journal,
    rows
      .slice(0, rows.findIndex((e) => e.type === 'leg1_sending') + 1)
      .map((e) => JSON.stringify(e) + '\n')
      .join(''),
  );
  const r = await executeFundingArb({ journal, resume: true }, venues);
  assert.equal(r.outcome, 'hedged');
  assert.equal(r.netDelta, '0');
  assert.equal(calls.length, 0);
});
