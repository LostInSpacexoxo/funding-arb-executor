# Funding arbitrage executor v0.1.0

## Goal

Ship an MIT, strict TypeScript library and Node 20+ CLI that compares spot/perpetual carry and cross-venue perpetual spreads on nine exchanges and executes bounded two-leg orders through their Siebly SDKs.

## Decisions

- Normalize depth to base units and funding to eight hours. Estimate round-trip costs from both sides of both books and explicit fee assumptions. Treat USD, USDC and USDT as nominal dollars and disclose the assumption.
- Use decimal arithmetic for lot matching, protected IOC limits and confirmed fills. Keep exchange order quantities separate from base exposure.
- Protect live calls with two explicit flags, environment credentials, preflight checks and a single-writer journal. Persist intent before submitting. Resolve acknowledged orders by venue order ID. Stop for reconciliation when acceptance or fill state is unknown.
- Compensate a known unhedged fill with a bounded opposing order. Keep simulations distinct from live inventory. Preserve SDK-generated attribution and disclose Hyperliquid fees.

## Acceptance and tests

Cover all nine public adapters, protected order payloads and wire attribution. Exercise funding arithmetic, synchronization, risk rejections, partial fills, crash recovery, tracked cancellation, unwind, CLI commands and credential redaction offline. Provide an opt-in public-only scan. Verify typecheck, build, tests and package contents.

## Implementation details

Spot and perpetual discovery run independently. A missing listing affects only that market. The live gate checks both the journal and venue open orders. An HTX spot account binding is resolved before live dispatch. Funding breakeven includes a 10 bps builder-fee allowance per Hyperliquid fill. Recovery can tighten entry limits and reports uncertain acceptance for manual reconciliation.
