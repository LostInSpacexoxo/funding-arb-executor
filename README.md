# funding-arb-executor

```sh
npm install github:LostInSpacexoxo/funding-arb-executor
```

**Hyperliquid fee disclosure.** `@siebly/hyperliquid-api` sets referral code `SIEBLY` and can request main-wallet approval for a **0.1% builder fee**. The CLI prints this disclosure to stderr on live commands. Plans show a builder-fee allowance when a leg uses Hyperliquid.

LostInSpacexoxo maintains this Node 20+ ESM CLI and TypeScript library. It compares funding carry across nine exchanges and can place two protected immediate-or-cancel (IOC) limit orders. All exchange data, account queries, orders and cancellations go through the Siebly SDKs. They are easy to use because they handle request signing, provide TypeScript request and response types, and support WebSocket reconnects. This release uses REST snapshots.

## Scan and plan

```sh
npx funding-arb-executor scan --symbol BTC
npx funding-arb-executor scan --symbol ETH --exchanges gateio,kucoin,okx --notional-usd 80 --json

npx funding-arb-executor plan --strategy spot-perp --symbol BTC \
  --long-exchange gateio --short-exchange kucoin --notional-usd 80

npx funding-arb-executor plan --strategy perp-perp --symbol ETH \
  --long-exchange bybit --short-exchange okx --notional-usd 80 --json
```

The scanner defaults to BTC and all nine venues. Each available spot can pair with any available perpetual. For each pair of perpetual venues, the scanner buys the lower normalized funding rate and sells the higher one. The JSON result includes venue snapshots, best bid and ask, depth in base units, instrument rules, mark and index prices, next funding times in Unix milliseconds, ranked opportunities and individual market errors. A venue can supply a perpetual leg even when its spot listing is unavailable.

- **Carry** uses the short funding rate per eight hours minus the long funding rate per eight hours. Spot funding is zero. Simple annualized APR in percent equals the eight-hour spread × 3 × 365 × 100. Ranking uses this spread, then estimated round-trip book cost to break ties.
- **Basis** compares the short sale VWAP with the long purchase VWAP. Slippage walks both entry books and both reverse-side exit books at the requested size. Costs are measured from each book's midpoint, including the bid/ask spread.
- **Breakeven** divides four trading fees plus entry and exit slippage by the eight-hour funding spread, in consistent units. Multiply by eight for hours. A nonpositive spread gives `null`. The estimate assumes current rates and books persist and values USD, USDC and USDT at parity. Basis is reported separately. Borrowing, transfers, collateral costs and future basis moves are outside the estimate.
- **Fees** default to 5 bps per taker fill. Scan maker assumptions with `--fee-mode maker --maker-fee-bps 2`. Set `--taker-fee-bps` for IOC planning and execution. The estimate adds 10 bps per Hyperliquid fill, or 20 bps per Hyperliquid leg over a round trip, to the selected trading fee.

The planner converts each quantity step to base units using its live contract multiplier. It selects the closest relative hedge within both lot budgets and favors larger exposure for equally close matches. `deltaImbalancePct` is the absolute base-quantity difference divided by the larger leg, times 100. An allowed plan contains the two venue-unit quantities, protected tick-rounded prices and SDK payloads. Venue-generated broker fields and client ID prefixes are applied by the SDK during submission. KuCoin client IDs are generated during planning. HTX spot needs an account ID. Set the optional numeric `HTX_SPOT_ACCOUNT_ID` for an exact keyless preview, or let live validation resolve the placeholder before journaling the order.

## Execute and recover

```sh
npx funding-arb-executor execute --strategy spot-perp --symbol BTC \
  --long-exchange gateio --short-exchange kucoin --notional-usd 80 \
  --run-id carry-trial --journal carry.jsonl

npx funding-arb-executor status --journal carry.jsonl
npx funding-arb-executor execute --resume --run-id carry-trial --journal carry.jsonl
npx funding-arb-executor unwind --run-id carry-trial --journal carry.jsonl
npx funding-arb-executor cancel --run-id carry-trial --journal carry.jsonl
```

These examples simulate execution and preview recovery. Live submission requires **both** `--live --confirm-live` and valid environment credentials for the selected venues. Use a new run ID for a live entry. A simulated run cannot be promoted. A denied plan or incomplete execution returns CLI exit code 2. Invalid flags, missing credentials and request errors return 1.

| Limit | Default | Scope |
| --- | ---: | --- |
| `--max-notional-usd` | 100 | Requested and protected notional per leg |
| `--max-open-orders` | 4 | Journal dispatches and active orders in the participating venue markets. Entry reserves capacity for both legs |
| `--max-slippage-bps` | 50 | Estimated fill cost relative to midpoint and worst executable price relative to the touch on each IOC |
| `--max-spread-bps` | 50 | Each entry book's bid/ask spread relative to its midpoint |
| `--max-delta-imbalance-pct` | 2 | Rounded entry quantities in base units |
| `--max-breakeven-hours` | 168 | Estimated hours to recover round-trip costs |

The planner also checks quantity steps, minimum size, minimum notional and available depth. Open-order counts are checked again before each live submission. Other clients can trade between a count and an order. Live trading assumes compatible one-way account modes and available balances and margin.

The default journal is `.funding-arb-journal.jsonl`. A process holds an exclusive file lock during an operation and syncs each intent to disk before dispatch. Use one persistent journal for the account pair. Keep it private and retain it across restarts. A live run records account fingerprints so recovery can detect credential changes.

| Recorded state | Recovery behavior |
| --- | --- |
| Both legs filled | `completed` with outcome `hedged`. Repeated resume returns the existing result |
| Leg 1 partially filled | An opposing IOC closes the confirmed first-leg fill |
| Leg 2 rejected or terminal with a partial fill | An opposing IOC closes the unmatched confirmed base exposure. Perpetual closes use reduce-only |
| Submitted with a venue order ID | Live resume queries the recorded ID for terminal cumulative fills |
| Dispatch persisted but acceptance unknown | Submission pauses. Check the venue's order history before taking further action |
| Unwind partially filled or below a tradable lot | Status retains the residual exposure. A subsequent unwind uses the remaining journal quantity and current book |

`status` reports gross filled base delta and tracked IDs. Unknown fill state gives `null` delta. Trading fees charged in base currency can change wallet inventory. `--resume` selects the latest run by default and rechecks an unsent leg against current rules, books and recorded limits. Live recovery needs the same flags as live entry. A dry resume of a live run inspects the journal. `cancel` targets acknowledged pending IDs. `unwind` sizes closes from confirmed fills less prior closes. Use `--run-id` to select one run. Without it, live cancel and unwind act on eligible live runs in the selected journal. A timeout, venue rejection, price movement or lot minimum can leave residual exposure.

## Library

```ts
import {
  scanOpportunities, planFundingArb, executeFundingArb,
  readJournal, unwindFundingArb, cancelJournalOrders,
  type PlanOptions,
} from 'funding-arb-executor';

const request: PlanOptions = {
  strategy: 'perp-perp',
  symbol: 'ETH',
  longExchange: 'bybit',
  shortExchange: 'okx',
  notionalUsd: '80',
  maxBreakevenHours: '96',
};

const scan = await scanOpportunities({ symbol: 'ETH', exchanges: ['bybit', 'okx'] });
console.table(scan.opportunities);
const plan = await planFundingArb(request);
if (plan.allowed) {
  const journal = 'carry.jsonl';
  const run = await executeFundingArb({ ...request, journal });
  const selected = { journal, runId: run.runId };
  console.log(await readJournal(journal));
  console.log(await executeFundingArb({ ...selected, resume: true }));
  console.log(await unwindFundingArb(selected));
  console.log(await cancelJournalOrders(selected));
}
```

Execution builds its own plan immediately before opening a run. Decimal quantities, prices and rates are returned as strings. The library uses the same risk limits and live flags (`live: true`, `confirmLive: true`) as the CLI.

## Exchanges and credentials

Public scan and plan work without keys. Supply credentials through the environment for live operations. The project includes no telemetry or postinstall scripts.

| Venue | Siebly SDK on npm | Source | Live environment variables |
| --- | --- | --- | --- |
| Gate.io | [gateio-api](https://www.npmjs.com/package/gateio-api) | [GitHub](https://github.com/sieblyio/gateio-api) | `GATEIO_API_KEY`, `GATEIO_API_SECRET` |
| KuCoin | [kucoin-api](https://www.npmjs.com/package/kucoin-api) | [GitHub](https://github.com/sieblyio/kucoin-api) | `KUCOIN_API_KEY`, `KUCOIN_API_SECRET`, `KUCOIN_API_PASSPHRASE` |
| Hyperliquid | [@siebly/hyperliquid-api](https://www.npmjs.com/package/@siebly/hyperliquid-api) | [GitHub](https://github.com/sieblyio/hyperliquid-api) | `HYPERLIQUID_PRIVATE_KEY`, `HYPERLIQUID_ACCOUNT_ADDRESS` |
| Kraken | [@siebly/kraken-api](https://www.npmjs.com/package/@siebly/kraken-api) | [GitHub](https://github.com/sieblyio/kraken-api) | `KRAKEN_SPOT_API_KEY`, `KRAKEN_SPOT_API_SECRET` for spot. `KRAKEN_FUTURES_API_KEY`, `KRAKEN_FUTURES_API_SECRET` for perpetuals |
| HTX | [@siebly/htx-api](https://www.npmjs.com/package/@siebly/htx-api) | [GitHub](https://github.com/sieblyio/htx-api) | `HTX_API_KEY`, `HTX_API_SECRET` |
| Binance | [binance](https://www.npmjs.com/package/binance) | [GitHub](https://github.com/sieblyio/binance) | `BINANCE_API_KEY`, `BINANCE_API_SECRET` |
| Bybit | [bybit-api](https://www.npmjs.com/package/bybit-api) | [GitHub](https://github.com/sieblyio/bybit-api) | `BYBIT_API_KEY`, `BYBIT_API_SECRET` |
| OKX | [okx-api](https://www.npmjs.com/package/okx-api) | [GitHub](https://github.com/sieblyio/okx-api) | `OKX_API_KEY`, `OKX_API_SECRET`, `OKX_API_PASSPHRASE` |
| Bitget | [bitget-api](https://www.npmjs.com/package/bitget-api) | [GitHub](https://github.com/sieblyio/bitget-api) | `BITGET_API_KEY`, `BITGET_API_SECRET`, `BITGET_API_PASSPHRASE` |

## Sample live output

Captured keyless on 2026-12-24 against live public funding rates and order books:

```text
$ npx funding-arb-executor scan --symbol BTC --exchanges gateio,kucoin,okx --notional-usd 80
┌─────────┬─────────────┬──────────┬──────────┬──────────────┬─────────┬───────────┬────────────────┬─────────────┐
│ (index) │ strategy    │ long     │ short    │ funding/8h % │ APR %   │ basis bps │ entry+exit bps │ breakeven h │
├─────────┼─────────────┼──────────┼──────────┼──────────────┼─────────┼───────────┼────────────────┼─────────────┤
│ 0       │ 'spot-perp' │ 'okx'    │ 'kucoin' │ '0.0107'     │ '11.72' │ '-3.65'   │ '0.04'         │ '149.8'     │
│ 1       │ 'spot-perp' │ 'kucoin' │ 'kucoin' │ '0.0107'     │ '11.72' │ '10.63'   │ '0.04'         │ '149.8'     │
│ 2       │ 'spot-perp' │ 'gateio' │ 'kucoin' │ '0.0107'     │ '11.72' │ '-0.47'   │ '0.73'         │ '155.0'     │
│ 3       │ 'spot-perp' │ 'okx'    │ 'okx'    │ '0.0100'     │ '10.95' │ '-3.77'   │ '0.04'         │ '160.3'     │
│ 4       │ 'spot-perp' │ 'okx'    │ 'gateio' │ '0.0100'     │ '10.95' │ '-4.06'   │ '0.04'         │ '160.3'     │
│ 9       │ 'perp-perp' │ 'okx'    │ 'kucoin' │ '0.0007'     │ '0.77'  │ '0.10'    │ '0.04'         │ '2290.3'    │
└─────────┴─────────────┴──────────┴──────────┴──────────────┴─────────┴───────────┴────────────────┴─────────────┘
```

```json
$ npx funding-arb-executor execute --strategy spot-perp --symbol BTC --long-exchange gateio --short-exchange kucoin --notional-usd 80 --max-breakeven-hours 500 --run-id carry-trial --journal carry.jsonl
$ npx funding-arb-executor status --journal carry.jsonl
[
  {
    "runId": "carry-trial",
    "live": false,
    "outcome": "hedged",
    "lastEvent": "completed",
    "netDelta": "0",
    "orderIds": [
      "sim-f9493eaa-c0a1-49ea-a37f-38ff20bf3b93",
      "sim-22edc2d2-2c56-4c5c-89ba-59468e438884"
    ],
    "orders": [
      { "slot": "leg1", "exchange": "gateio", "state": "terminal", "orderId": "sim-f9493eaa-c0a1-49ea-a37f-38ff20bf3b93", "filled": "0.001" },
      { "slot": "leg2", "exchange": "kucoin", "state": "terminal", "orderId": "sim-22edc2d2-2c56-4c5c-89ba-59468e438884", "filled": "1" }
    ]
  }
]
```

## Verification

```sh
npm ci
npm run typecheck
npm run build
npm test
npm pack --dry-run
```

The default suite uses synthetic books, SDK responses and signed requests sent to loopback HTTP servers. To check public market availability on all nine exchanges, run `VERIFY_LIVE=1 npm run test:live`. This opt-in test uses keyless SDK clients and reads public data only.

MIT licensed. See [LICENSE](LICENSE).
