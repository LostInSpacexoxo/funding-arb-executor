import { createAdapters } from '../dist/adapters/index.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { scanOpportunities, exchanges } from '../dist/index.js';
test(
  'keyless public funding and order books on all requested exchanges',
  { skip: process.env.VERIFY_LIVE !== '1' },
  async (t) => {
    const scan = await scanOpportunities({ symbol: 'BTC' }, createAdapters({ env: {} }));
    t.diagnostic(JSON.stringify(scan.errors));
    assert.equal(scan.snapshots.length, exchanges.length);
    for (const s of scan.snapshots) {
      assert.ok(Number.isFinite(Number(s.fundingRate)));
      assert.ok(Number(s.markPrice) > 0 && s.nextFundingTime > 0);
      assert.ok(s.perp.book.asks.length && s.perp.book.bids.length);
    }
  },
);
