import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

function cli(...args) {
  const r = spawnSync(
    process.execPath,
    ['--import', './test/offline.mjs', '--import', './test/cli-market.mjs', 'dist/cli.js', ...args],
    { encoding: 'utf8', env: { PATH: process.env.PATH } },
  );
  return { status: r.status, out: r.stdout, err: r.stderr };
}
test('installed CLI command surfaces and journal round trip', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'funding-cli-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const journal = ['--journal', join(dir, 'journal.jsonl')],
    legs = [
      '--symbol',
      'BTC',
      '--strategy',
      'spot-perp',
      '--long-exchange',
      'gateio',
      '--short-exchange',
      'gateio',
    ];
  assert.match(cli('--help').out, /max-delta-imbalance-pct/);
  assert.match(cli('scan', '--exchanges', 'gateio').out, /breakeven h/);
  const json = (...args) => {
    const r = cli(...args, '--json');
    assert.equal(r.status, 0, r.err);
    return JSON.parse(r.out);
  };
  assert.equal(json('scan', '--exchanges', 'gateio').opportunities.length, 1);
  assert.equal(json('plan', ...legs).allowed, true);
  assert.equal(json('execute', ...legs, ...journal).outcome, 'hedged');
  assert.equal(json('execute', '--resume', ...journal).live, false);
  assert.equal(json('status', ...journal)[0].netDelta, '0');
  assert.equal(json('unwind', ...journal)[0].proposed.length, 2);
  assert.deepEqual(json('cancel', ...journal)[0].orderIds, []);
  for (const cmd of ['execute', 'unwind', 'cancel']) {
    const r = cli(cmd, '--live', ...journal);
    assert.equal(r.status, 1);
    assert.match(r.err, /SIEBLY.*0\.1%/);
    assert.match(r.err, /confirm-live/);
  }
  const missing = cli('execute', ...legs, ...journal, '--live', '--confirm-live');
  assert.equal(missing.status, 1);
  assert.match(missing.err, /Missing live credentials/);
});
