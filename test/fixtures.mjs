export const request = {
  strategy: 'spot-perp',
  symbol: 'BTC',
  longExchange: 'gateio',
  shortExchange: 'kucoin',
  notionalUsd: 80,
};
export function snapshot(exchange) {
  const book = { bids: [['100', '10']], asks: [['100', '10']] };
  const rules = {
    instrument: 'BTC_USDT',
    tick: '0.01',
    step: '0.001',
    minSize: '0.001',
    minNotional: '1',
    multiplier: '1',
  };
  return {
    exchange,
    symbol: 'BTC',
    quote: 'USDT',
    spot: { book, rules },
    perp: { book, rules: { ...rules, instrument: 'XBTUSDTM', multiplier: '0.1', step: '1', minSize: '1' } },
    markPrice: '100',
    indexPrice: '100',
    fundingRate: exchange === 'gateio' ? '0.004' : '0.001',
    intervalHours: exchange === 'gateio' ? '8' : '1',
    nextFundingTime: Date.now() + 3600000,
  };
}
export function adapters(config = {}) {
  return Object.fromEntries(
    ['gateio', 'kucoin', 'okx'].map((exchange) => [
      exchange,
      {
        exchange,
        async fetch() {
          if (exchange === 'okx') throw Error('unavailable');
          return (config.snapshot ?? snapshot)(exchange);
        },
        broker() {
          if (!config.broker) throw Error('unexpected private call');
          return config.broker(exchange);
        },
      },
    ]),
  );
}
