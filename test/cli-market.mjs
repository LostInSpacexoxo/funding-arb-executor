// Feed the real Gate SDK deterministic public responses in CLI subprocess tests.
const data = {
  '/spot/currency_pairs/BTC_USDT': {
    id: 'BTC_USDT',
    trade_status: 'tradable',
    amount_precision: 5,
    precision: 2,
    min_base_amount: '0.00001',
    min_quote_amount: '1',
  },
  '/futures/usdt/contracts/BTC_USDT': {
    name: 'BTC_USDT',
    type: 'direct',
    status: 'trading',
    order_price_round: '0.01',
    order_size_min: 1,
    quanto_multiplier: '0.01',
    mark_price: '100',
    index_price: '100',
    funding_rate: '0.001',
    funding_interval: 28800,
    funding_next_apply: Math.floor(Date.now() / 1000) + 3600,
  },
  '/spot/order_book': { bids: [['99.99', '10']], asks: [['100', '10']] },
  '/futures/usdt/order_book': { bids: [{ p: '100', s: 1000 }], asks: [{ p: '100.01', s: 1000 }] },
};
globalThis.fetch = async (url, init) => {
  const fixture = data[new URL(url).pathname.replace('/api/v4', '')];
  if (!fixture || init.method !== 'GET' || Object.keys(init.headers).some((k) => k.toLowerCase() === 'key'))
    throw Error('Unexpected request in CLI smoke test');
  return new Response(JSON.stringify(fixture));
};
