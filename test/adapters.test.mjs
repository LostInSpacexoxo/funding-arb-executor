import { createAdapters } from '../dist/adapters/index.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { exchanges, planFundingArb } from '../dist/index.js';

const start = Date.UTC(2026, 0, 1),
  next = start + 3600000,
  rate = '0.0001';
const book = {
  bids: [
    ['100', '10'],
    ['99.9', '5'],
  ],
  asks: [
    ['100.1', '10'],
    ['100.2', '5'],
  ],
};
const contractBook = { bids: [['101', '100']], asks: [['101.1', '100']] };
const tick = '0.01',
  step = '0.001';
const bit = (data) => ({ code: '00000', data }),
  ku = (data) => ({ code: '200000', data }),
  by = (result) => ({ retCode: 0, result });
const row = (x) => ({ list: [x] });
const name = 'BTCUSDT',
  swap = 'BTC-USDT-SWAP';
const bl = [
  { filterType: 'PRICE_FILTER', tickSize: tick },
  { filterType: 'LOT_SIZE', stepSize: step, minQty: step },
];

function responses() {
  const spotBin = {
    symbol: name,
    status: 'TRADING',
    filters: [...bl, { filterType: 'NOTIONAL', minNotional: '5' }],
  };
  const perpBin = {
    ...spotBin,
    contractType: 'PERPETUAL',
    marginAsset: 'USDT',
    filters: [...bl, { filterType: 'MIN_NOTIONAL', notional: '5' }],
  };
  const bInstr = { symbol: name, status: 'Trading', priceFilter: { tickSize: tick } };
  const sb = {
    symbol: 'BTC_USDT',
    id: 'BTC_USDT',
    trade_status: 'tradable',
    amount_precision: 3,
    precision: 2,
    min_base_amount: step,
    min_quote_amount: '5',
  };
  const gateLevels = (xs) => xs.map(([p, s]) => ({ p, s: Number(s) }));
  const okxInst = { state: 'live', tickSz: tick, lotSz: step, minSz: step };
  const hlevel = (xs) => xs.map(([px, sz]) => ({ px, sz, n: 1 }));
  return {
    binance: {
      spot: {
        getExchangeInfo: { symbols: [spotBin] },
        getOrderBook: book,
        getAccountInformation: {},
        submitNewOrder: { orderId: 1, executedQty: '0.3' },
        cancelOrder: {},
      },
      perp: {
        getExchangeInfo: { symbols: [perpBin] },
        getOrderBook: contractBook,
        getFundingRates: [{ symbol: name, fundingIntervalHours: 1 }],
        getMarkPrice: { markPrice: '101', indexPrice: '100', lastFundingRate: rate, nextFundingTime: next },
        getAccountInformationV3: {},
        submitNewOrder: { orderId: 2, executedQty: '0.3' },
        cancelOrder: {},
      },
    },
    bybit: {
      getInstrumentsInfo: (p) =>
        by(
          row(
            p.category === 'spot'
              ? { ...bInstr, lotSizeFilter: { basePrecision: step, minOrderQty: step, minOrderAmt: '5' } }
              : {
                  ...bInstr,
                  contractType: 'LinearPerpetual',
                  settleCoin: 'USDT',
                  fundingInterval: 60,
                  lotSizeFilter: { qtyStep: step, minOrderQty: step, minNotionalValue: '5' },
                },
          ),
        ),
      getOrderbook: (p) => {
        const b = p.category === 'spot' ? book : contractBook;
        return by({ b: b.bids, a: b.asks });
      },
      getTickers: by(row({ markPrice: '101', indexPrice: '100', fundingRate: rate, nextFundingTime: next })),
      getWalletBalance: by({}),
      submitOrder: by({ orderId: '1' }),
      getHistoricOrders: by(row({ orderId: '1', cumExecQty: '0.3' })),
      cancelOrder: by({}),
    },
    gateio: {
      getSpotCurrencyPair: sb,
      getSpotOrderBook: book,
      getFuturesContract: {
        name: 'BTC_USDT',
        type: 'direct',
        order_price_round: tick,
        order_size_min: 1,
        quanto_multiplier: '.1',
        mark_price: '101',
        index_price: '100',
        funding_rate: rate,
        funding_interval: 3600,
        funding_next_apply: next / 1000,
      },
      getFuturesOrderBook: { bids: gateLevels(contractBook.bids), asks: gateLevels(contractBook.asks) },
      getSpotAccounts: [],
      getFuturesAccount: {},
      submitSpotOrder: { id: '1', filled_amount: '0.3' },
      submitFuturesOrder: (p) => ({ id: 2, size: p.size, left: 0 }),
      cancelSpotOrder: {},
      cancelFuturesOrder: {},
    },
    kucoin: {
      spot: {
        getSymbol: ku({
          symbol: 'BTC-USDT',
          enableTrading: true,
          priceIncrement: tick,
          baseIncrement: step,
          baseMinSize: step,
          minFunds: '5',
        }),
        getOrderBookLevel20: ku(book),
        getBalances: ku([]),
        submitHFOrderSync: ku({ orderId: '1', dealSize: '0.3' }),
        cancelHFOrderByClientOId: ku({}),
      },
      perp: {
        getSymbol: ku({
          symbol: 'XBTUSDTM',
          status: 'Open',
          isInverse: false,
          expireDate: null,
          tickSize: tick,
          lotSize: 1,
          multiplier: '.1',
          markPrice: 101,
          indexPrice: 100,
        }),
        getPartOrderBookLevel2Depth20: ku(contractBook),
        get: (path) => {
          assert.equal(path, 'api/v1/funding-rate/XBTUSDTM/current');
          return ku({ value: rate, granularity: 3600000, fundingTime: next });
        },
        getBalance: ku({}),
        submitOrder: ku({ orderId: '2' }),
        getOrderByOrderId: ku({ dealSize: 3 }),
        cancelOrderByClientOid: ku({}),
      },
    },
    okx: {
      getInstruments: (p) => [
        p.instType === 'SPOT'
          ? { ...okxInst, instId: 'BTC-USDT' }
          : {
              ...okxInst,
              instId: swap,
              ctType: 'linear',
              ctValCcy: 'BTC',
              ctVal: '.1',
              ctMult: '1',
              lotSz: '1',
              minSz: '1',
            },
      ],
      getOrderBook: (p) => [p.instId === swap ? contractBook : book],
      getMarkPrice: [{ markPx: '101' }],
      getIndexTickers: [{ idxPx: '100' }],
      getFundingRate: [{ fundingRate: rate, fundingTime: next, nextFundingTime: next + 3600000 }],
      getBalance: [],
      submitOrder: [{ ordId: '1', sCode: '0' }],
      getOrderDetails: (p) => [{ ordId: '1', accFillSz: p.instId === swap ? '3' : '0.3' }],
      cancelOrder: [{ sCode: '0' }],
    },
    bitget: {
      getSpotSymbolInfo: bit([
        {
          symbol: name,
          status: 'online',
          pricePrecision: '2',
          quantityPrecision: '3',
          minTradeAmount: step,
          minTradeUSDT: '5',
        },
      ]),
      getFuturesContractConfig: bit([
        {
          symbol: name,
          symbolStatus: 'normal',
          symbolType: 'perpetual',
          pricePlace: '3',
          priceEndStep: '10',
          sizeMultiplier: step,
          minTradeNum: step,
          minTradeUSDT: '5',
        },
      ]),
      getSpotOrderBookDepth: bit(book),
      getFuturesMergeDepth: bit(contractBook),
      getFuturesCurrentFundingRate: bit([{ fundingRate: rate, fundingRateInterval: '1', nextUpdate: next }]),
      getFuturesTicker: bit([{ markPrice: '101', indexPrice: '100' }]),
      getSpotAccountAssets: bit([]),
      getFuturesAccountAssets: bit([]),
      spotSubmitOrder: bit({ orderId: '1' }),
      getSpotOrder: bit([{ orderId: '1', baseVolume: '0.3' }]),
      futuresSubmitOrder: bit({ orderId: '2' }),
      getFuturesOrder: bit({ baseVolume: '0.3' }),
      spotCancelOrder: bit({}),
      futuresCancelOrder: bit({}),
    },
    kraken: {
      spot: {
        getAssetPairs: {
          result: {
            XXBTZUSD: {
              altname: 'XBTUSD',
              status: 'online',
              tick_size: tick,
              lot_decimals: 3,
              ordermin: step,
              costmin: '5',
            },
          },
        },
        getOrderBook: { result: { XXBTZUSD: book } },
        getAccountBalance: { error: [], result: {} },
        submitOrder: { result: { txid: ['1'] } },
        getOrders: { result: { 1: { vol_exec: '0.3' } } },
        cancelOrder: { result: { count: 1 } },
      },
      perp: {
        getInstruments: {
          instruments: [
            {
              symbol: 'PF_XBTUSD',
              tradeable: true,
              type: 'flexible_futures',
              tickSize: tick,
              contractValueTradePrecision: 0,
              contractSize: '.1',
            },
          ],
        },
        getOrderbook: { orderBook: contractBook },
        getTicker: {
          serverTime: new Date(start + 1000).toISOString(),
          ticker: { tag: 'perpetual', markPrice: 101, indexPrice: 100 },
        },
        getHistoricalFundingRates: {
          rates: [start - 3600000, start].map((t) => ({
            timestamp: new Date(t).toISOString(),
            relativeFundingRate: rate,
          })),
        },
        getAccounts: { result: 'success' },
        submitOrder: { sendStatus: { order_id: '2', status: 'filled' } },
        cancelOrder: { cancelStatus: { status: 'cancelled' } },
      },
    },
    htx: {
      spot: {
        getMarketSymbolsSettings: {
          data: [{ symbol: 'btcusdt', state: 'online', pp: 2, ap: 3, minov: '5', lominoa: step }],
        },
        getMarketDepth: { tick: book },
        getAccounts: { data: [{ type: 'spot', state: 'working', id: 1 }] },
        submitOrder: { data: '1' },
        getOrder: { data: { 'field-amount': '0.3' } },
        cancelOrderByClientId: { status: 'ok' },
      },
      perp: {
        getLinearSwapContractInfo: {
          data: [
            {
              contract_code: 'BTC-USDT',
              contract_status: 1,
              business_type: 'swap',
              contract_size: '.1',
              price_tick: tick,
            },
          ],
        },
        getLinearSwapMarketDepth: { tick: contractBook },
        getLinearSwapFundingRate: {
          data: { funding_time: next, next_funding_time: null, funding_rate: rate },
        },
        getLinearSwapHistoricalFundingRate: { data: { data: [{ funding_time: start }] } },
        getLinearSwapIndexPrice: { data: [{ index_price: 100 }] },
        getLinearSwapMarkKlines: { data: [{ close: 101 }] },
        getLinearSwapCrossAccountInfo: { status: 'ok' },
        submitLinearSwapCrossOrder: { data: { order_id_str: '2' } },
        getLinearSwapCrossOrderInfo: { data: [{ trade_volume: 3 }] },
        cancelLinearSwapCrossOrder: { data: { errors: [], successes: '2' } },
      },
    },
    hyperliquid: {
      getSpotMetadata: {
        tokens: [
          { index: 0, name: 'USDC', szDecimals: 6 },
          { index: 150, name: 'HYPE', szDecimals: 3 },
        ],
        universe: [{ index: 107, name: '@107', tokens: [150, 0] }],
      },
      getPerpAssetContexts: [
        { collateralToken: 0, universe: [{ name: 'HYPE', szDecimals: 3 }] },
        [{ markPx: '101', oraclePx: '100', funding: rate }],
      ],
      getOrderBook: (p) => {
        const b = p.coin === '@107' ? book : contractBook;
        return { coin: p.coin, time: start + 1000, levels: [hlevel(b.bids), hlevel(b.asks)] };
      },
      getAccountAddress: 'signer-placeholder',
      getUserRole: { role: 'agent', data: { user: 'placeholder' } },
      submitLimitOrder: {
        status: 'ok',
        response: { data: { statuses: [{ filled: { oid: 1, totalSz: '0.3' } }] } },
      },
      cancelOrdersByClientOrderId: { status: 'ok', response: { data: { statuses: ['success'] } } },
    },
  };
}

function mock(def, calls) {
  return Object.fromEntries(
    Object.entries(def).map(([name, value]) => [
      name,
      name === 'spot' || name === 'perp'
        ? mock(value, calls)
        : async (p) => {
            calls.push([name, p]);
            return typeof value === 'function' ? value(p) : value;
          },
    ]),
  );
}
const env = new Proxy({}, { get: () => 'placeholder' });
const sides = {
  gateio: ['submitSpotOrder', 'submitFuturesOrder'],
  kucoin: ['submitHFOrderSync', 'submitOrder'],
  kraken: ['submitOrder', 'submitOrder'],
  htx: ['submitOrder', 'submitLinearSwapCrossOrder'],
  hyperliquid: ['submitLimitOrder', 'submitLimitOrder'],
  binance: ['submitNewOrder', 'submitNewOrder'],
  bybit: ['submitOrder', 'submitOrder'],
  okx: ['submitOrder', 'submitOrder'],
  bitget: ['spotSubmitOrder', 'futuresSubmitOrder'],
};
for (const exchange of exchanges)
  test(exchange + ' maps both SDK books, rules, funding and protected IOC orders', async () => {
    const calls = [],
      adapters = createAdapters({ clients: { [exchange]: mock(responses()[exchange], calls) }, env });
    const adapter = adapters[exchange];
    const s = await adapter.fetch(exchange === 'hyperliquid' ? 'HYPE' : 'BTC');
    assert.equal(s.intervalHours, '1');
    assert.equal(s.fundingRate, rate);
    assert.equal(s.nextFundingTime, next);
    assert.deepEqual(s.spot.book.bids[0], ['100', '10']);
    assert.equal(s.perp.book.bids[0][0], '101');
    assert.equal(s.perp.book.bids[0][1], s.perp.rules.multiplier === '0.1' ? '10' : '100');
    assert.equal(s.markPrice, '101');
    assert.equal(s.indexPrice, '100');
    const plan = await planFundingArb(
      {
        strategy: 'spot-perp',
        symbol: s.symbol,
        longExchange: exchange,
        shortExchange: exchange,
        notionalUsd: 80,
        maxBreakevenHours: 99999,
      },
      adapters,
    );
    assert.deepEqual(plan.reasons, []);
    const broker = adapter.broker();
    await broker.validate();
    for (const [i, l] of plan.legs.entries()) {
      calls.length = 0;
      const result = await broker.submit(l);
      assert.ok(result.orderId);
      assert.equal(calls[0][0], sides[exchange][i]);
      assert.deepEqual(
        calls[0][1],
        exchange === 'htx' && i === 0 ? { ...l.payload, 'account-id': calls[0][1]['account-id'] } : l.payload,
      );
    }
  });
test('Gate requests fractional contract metadata through the actual SDK transport', async (t) => {
  const fixtures = responses().gateio;
  const paths = {
    '/spot/currency_pairs/BTC_USDT': fixtures.getSpotCurrencyPair,
    '/spot/order_book': fixtures.getSpotOrderBook,
    '/futures/usdt/contracts/BTC_USDT': {
      ...fixtures.getFuturesContract,
      enable_decimal: true,
      order_size_min: '0.1',
    },
    '/futures/usdt/order_book': fixtures.getFuturesOrderBook,
  };
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const path = new URL(url).pathname.replace('/api/v4', '');
    assert.equal(init.headers['X-Gate-Size-Decimal'], '1');
    assert.equal(init.headers.KEY, undefined);
    assert.equal(init.method, 'GET');
    assert.ok(Object.hasOwn(paths, path));
    requests.push(path);
    return new Response(JSON.stringify(paths[path]));
  });
  const result = await createAdapters({ env: {} }).gateio.fetch('BTC');
  assert.equal(result.perp.rules.step, '0.1');
  assert.equal(requests.length, 4);
});

test('a venue with missing spot can still supply the short perpetual', async () => {
  const defs = responses();
  defs.kucoin.spot.getSymbol = () => {
    throw Error('missing');
  };
  const adapters = createAdapters({
    clients: { gateio: mock(defs.gateio, []), kucoin: mock(defs.kucoin, []) },
  });
  const result = await adapters.kucoin.fetch('BTC');
  assert.equal(result.spot, undefined);
  assert.ok(result.perp.book.bids.length);
  assert.equal(result.errors[0].market, 'spot');
  const plan = await planFundingArb(
    {
      strategy: 'spot-perp',
      symbol: 'BTC',
      longExchange: 'gateio',
      shortExchange: 'kucoin',
      notionalUsd: 80,
      maxBreakevenHours: 99999,
    },
    adapters,
  );
  assert.equal(plan.allowed, true);
});

test('status queries distinguish open IOC acknowledgements from terminal partial fills', async () => {
  for (const exchange of exchanges) {
    let terminal = false;
    const values = {
      gateio: {
        getFuturesOrder: () => ({ id: '42', size: '-3', left: '-2', status: terminal ? 'finished' : 'open' }),
      },
      binance: {
        perp: {
          getOrder: () => ({
            orderId: 42,
            executedQty: '1',
            status: terminal ? 'EXPIRED' : 'PARTIALLY_FILLED',
          }),
        },
      },
      kucoin: { perp: { getOrderByOrderId: () => ku({ id: '42', isActive: !terminal, dealSize: '1' }) } },
      bybit: {
        getHistoricOrders: () =>
          by(row({ orderId: '42', orderStatus: terminal ? 'Cancelled' : 'New', cumExecQty: '1' })),
      },
      okx: {
        getOrderDetails: () => [{ ordId: '42', state: terminal ? 'canceled' : 'live', accFillSz: '1' }],
      },
      htx: {
        perp: {
          getLinearSwapCrossOrderInfo: () => ({
            data: [{ order_id_str: '42', status: terminal ? 5 : 3, trade_volume: 1 }],
          }),
        },
      },
      bitget: {
        getFuturesOrder: () => bit({ orderId: '42', state: terminal ? 'canceled' : 'live', baseVolume: '1' }),
      },
      kraken: {
        perp: {
          getOrderStatus: () => ({
            orders: [
              { order: { orderId: '42', filled: 1 }, status: terminal ? 'CANCELLED' : 'ENTERED_BOOK' },
            ],
          }),
        },
      },
      hyperliquid: {
        getOrderStatus: () => ({
          status: 'order',
          order: { status: terminal ? 'canceled' : 'open', order: { oid: 42, origSz: '3', sz: '2' } },
        }),
      },
    };
    const b = createAdapters({ env, clients: { [exchange]: mock(values[exchange], []) } })[exchange].broker();
    const l = { market: 'perp', instrument: 'BTC', quantity: '3' };
    assert.equal((await b.inspect(l, '42')).filledQuantity, undefined, exchange);
    terminal = true;
    assert.deepEqual(await b.inspect(l, '42'), { orderId: '42', filledQuantity: '1' }, exchange);
  }
});
