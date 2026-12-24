#!/usr/bin/env node
import { createAdapters } from './adapters/index.js';
import { parseArgs } from 'node:util';
import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import {
  scanOpportunities,
  planFundingArb,
  executeFundingArb,
  unwindFundingArb,
  cancelJournalOrders,
  readJournal,
  hyperliquidNotice,
  check,
  exchanges,
  safeMessage,
  type Exchange,
  type PlanOptions,
} from './index.js';
import { liveMode } from './execution.js';

const help = `funding-arb-executor 0.1.0

  scan       Rank spot-perp and perp-perp opportunities
  plan       Show synchronized IOC legs and the risk verdict
  execute    Simulate a plan or submit both guarded legs
  status     Show journal runs, terminal fills, order IDs and net base delta
  unwind     Preview or close journaled exposure
  cancel     Preview or cancel acknowledged journal orders

Market selection
  --symbol BTC    --exchanges gateio,kucoin    --notional-usd 100
  --strategy spot-perp|perp-perp    --long-exchange NAME    --short-exchange NAME
  --fee-mode maker|taker (scan)     --maker-fee-bps 2       --taker-fee-bps 5

Risk limits
  --max-notional-usd 100    --max-open-orders 4      --max-slippage-bps 50
  --max-spread-bps 50       --max-delta-imbalance-pct 2    --max-breakeven-hours 168

Execution and output
  --journal PATH    --run-id ID    --resume    --json    --live --confirm-live
  execute, unwind and cancel default to dry-run. Resume selects the latest run unless --run-id is given.
`;
function exchange(s: unknown): Exchange {
  check(exchanges.includes(s as Exchange), 'Select a supported exchange');
  return s as Exchange;
}
function args(argv: string[]) {
  const string = { type: 'string' } as const,
    bool = { type: 'boolean' } as const;
  try {
    return parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        help: { ...bool, short: 'h' },
        version: bool,
        json: bool,
        live: bool,
        'confirm-live': bool,
        resume: bool,
        symbol: string,
        strategy: string,
        exchanges: string,
        'long-exchange': string,
        'short-exchange': string,
        'notional-usd': string,
        'fee-mode': string,
        'maker-fee-bps': string,
        'taker-fee-bps': string,
        'max-notional-usd': string,
        'max-open-orders': string,
        'max-slippage-bps': string,
        'max-spread-bps': string,
        'max-delta-imbalance-pct': string,
        'max-breakeven-hours': string,
        journal: string,
        'run-id': string,
      },
    });
  } catch {
    throw new Error('Invalid arguments');
  }
}
export async function runCli(argv: string[], adapters = createAdapters()) {
  const { values: v, positionals } = args(argv);
  if (v.help || (!positionals.length && !v.version)) {
    console.log(help);
    return 0;
  }
  if (v.version) {
    console.log('0.1.0');
    return 0;
  }
  check(positionals.length === 1, 'Specify one command');
  const cmd = positionals[0];
  if (v.live) console.error(hyperliquidNotice);
  const flags = { live: v.live, confirmLive: v['confirm-live'], journal: v.journal, runId: v['run-id'] };
  const caps = {
    maxNotionalUsd: v['max-notional-usd'],
    maxSlippageBps: v['max-slippage-bps'],
    maxOpenOrders: v['max-open-orders'] === undefined ? undefined : Number(v['max-open-orders']),
    maxSpreadBps: v['max-spread-bps'],
    maxDeltaImbalancePct: v['max-delta-imbalance-pct'],
    maxBreakevenHours: v['max-breakeven-hours'],
  };
  // Omitted flags must preserve recorded limits during recovery.
  const risk = Object.fromEntries(Object.entries(caps).filter(([, n]) => n !== undefined));
  const symbol = v.symbol ?? 'BTC',
    fees = { makerFeeBps: v['maker-fee-bps'], takerFeeBps: v['taker-fee-bps'] };
  let result: unknown,
    code = 0;
  if (['execute', 'unwind', 'cancel'].includes(cmd!)) liveMode(flags);
  if (cmd === 'scan') {
    check(!v['fee-mode'] || ['maker', 'taker'].includes(v['fee-mode']), 'Invalid fee mode');
    const scan = await scanOpportunities(
      {
        symbol,
        exchanges: v.exchanges?.split(',').map(exchange),
        notionalUsd: v['notional-usd'],
        ...fees,
        feeMode: v['fee-mode'] as 'maker' | 'taker' | undefined,
      },
      adapters,
    );
    if (!v.json) {
      console.table(
        scan.opportunities.map((o) => ({
          strategy: o.strategy,
          long: o.longExchange,
          short: o.shortExchange,
          'funding/8h %': (Number(o.fundingSpread8h) * 100).toFixed(4),
          'APR %': Number(o.aprPct).toFixed(2),
          'basis bps': Number(o.basisBps).toFixed(2),
          'entry+exit bps': (Number(o.entrySlippageBps) + Number(o.exitSlippageBps)).toFixed(2),
          'breakeven h': o.breakevenHours === null ? 'never' : Number(o.breakevenHours).toFixed(1),
        })),
      );
      for (const e of scan.errors) console.error(e.exchange + ' ' + e.message);
      return scan.snapshots.length ? 0 : 1;
    }
    result = scan;
    code = scan.snapshots.length ? 0 : 1;
  } else if (cmd === 'status') {
    const runs = await readJournal(v.journal);
    const selected = v['run-id'] ? runs.filter((r) => r.runId === v['run-id']) : runs;
    result = selected.map((r) => ({
      runId: r.runId,
      live: r.live,
      outcome: r.outcome,
      lastEvent: r.lastEvent,
      netDelta: r.netDelta,
      orderIds: r.orderIds,
      orders: r.orders.map((o) => ({
        slot: o.slot,
        exchange: o.leg.exchange,
        state: o.state,
        orderId: o.orderId,
        filled: o.filled,
      })),
    }));
  } else if (cmd === 'unwind') {
    const rows = await unwindFundingArb({ ...flags, ...risk }, adapters);
    result = rows;
    if (v.live && rows.some((x) => x.run.orders.length && x.run.outcome !== 'flat')) code = 2;
  } else if (cmd === 'cancel') {
    const rows = await cancelJournalOrders(flags, adapters);
    result = rows;
    if (v.live && rows.some((x) => x.run.openOrders)) code = 2;
  } else if (cmd === 'execute' && v.resume) {
    const r = await executeFundingArb({ ...flags, ...risk, resume: true }, adapters);
    result = r;
    code = r.outcome === 'hedged' ? 0 : 2;
  } else if (cmd === 'plan' || cmd === 'execute') {
    const options: PlanOptions = {
      symbol,
      strategy: v.strategy as PlanOptions['strategy'],
      longExchange: exchange(v['long-exchange']),
      shortExchange: exchange(v['short-exchange']),
      notionalUsd: v['notional-usd'],
      ...fees,
      ...risk,
    };
    if (cmd === 'plan') {
      const p = await planFundingArb(options, adapters);
      result = p;
      code = p.allowed ? 0 : 2;
    } else {
      const r = await executeFundingArb({ ...options, ...flags }, adapters);
      result = r;
      code = r.outcome === 'hedged' ? 0 : 2;
    }
  } else check(false, 'Unknown command. Use --help');
  console.log(JSON.stringify(result, null, v.json ? undefined : 2));
  return code;
}
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  runCli(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((e) => {
      console.error(safeMessage(e, 'Command failed. Check arguments and journal access.'));
      process.exitCode = 1;
    });
}
