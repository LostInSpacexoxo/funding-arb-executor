import { createAdapters } from '../dist/adapters/index.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { RestClient as Gate } from 'gateio-api';
import { FuturesClient as Kucoin, SpotClient as KucoinSpot } from 'kucoin-api';
import { RestClient as Hyperliquid } from '@siebly/hyperliquid-api';
import { DerivativesClient as Kraken } from '@siebly/kraken-api';
import { FuturesClient as Htx, SpotClient as HtxSpot } from '@siebly/htx-api';
import { USDMClient as Binance, MainClient as BinanceSpot } from 'binance';
import { RestClientV5 as Bybit } from 'bybit-api';
import { RestClient as Okx } from 'okx-api';
import { RestClientV2 as Bitget } from 'bitget-api';
import { hyperliquidNotice } from '../dist/index.js';

const reply = {
  gateio: { id: '42', status: 'finished', size: 1, left: 0 },
  kucoin: { code: '200000', data: { orderId: '42' } },
  kraken: { result: 'success', sendStatus: { order_id: '42', status: 'filled' } },
  htx: { status: 'ok', data: { order_id_str: '42' } },
  binance: { orderId: 42, status: 'FILLED', executedQty: '1' },
  bybit: { retCode: 0, result: { orderId: '42' } },
  okx: { code: '0', msg: '', data: [{ ordId: '42', sCode: '0' }] },
  bitget: { code: '00000', data: { orderId: '42' } },
};
function hlReply(p) {
  switch (p.type ?? p.action?.type) {
    case 'meta':
      return { universe: [{ name: 'BTC', szDecimals: 3, maxLeverage: 10 }], collateralToken: 0 };
    case 'spotMeta':
      return { tokens: [], universe: [] };
    case 'perpDexs':
      return [null];
    case 'userRole':
      return { role: 'user' };
    case 'maxBuilderFee':
      return 0;
    case 'order':
      return {
        status: 'ok',
        response: {
          type: 'order',
          data: { statuses: [{ filled: { oid: 42, totalSz: '1', avgPx: '100' } }] },
        },
      };
    default:
      return { status: 'ok', response: { type: 'default' } };
  }
}
function client(exchange, auth) {
  switch (exchange) {
    case 'gateio':
      return new Gate(auth);
    case 'kucoin':
      return { perp: new Kucoin(auth), spot: new KucoinSpot(auth) };
    case 'kraken':
      return { perp: new Kraken(auth) };
    case 'htx':
      return { perp: new Htx(auth), spot: new HtxSpot(auth) };
    case 'hyperliquid':
      return new Hyperliquid(auth);
    case 'binance': {
      const o = {
        api_key: auth.apiKey,
        api_secret: auth.apiSecret,
        customFetchFn: auth.customFetchFn,
        disableTimeSync: true,
      };
      return { perp: new Binance(o), spot: new BinanceSpot(o) };
    }
    case 'okx':
      return new Okx({ ...auth, apiPass: auth.apiPassphrase });
    case 'bybit':
      return new Bybit({ key: auth.apiKey, secret: auth.apiSecret, customFetchFn: auth.customFetchFn });
    case 'bitget':
      return new Bitget({ ...auth, apiPass: auth.apiPassphrase });
  }
}
const variants = [...Object.keys(reply), 'hyperliquid', 'binance.spot', 'kucoin.spot', 'htx.spot'];
for (const variant of variants)
  test(variant + ' preserves SDK attribution on a signed loopback request', async (t) => {
    const [exchange, market = 'perp'] = variant.split('.');
    const requests = [],
      logs = [];
    const apiKey = randomUUID(),
      apiSecret = randomBytes(32).toString('base64'),
      apiPassphrase = randomUUID();
    const privateKey = '0x' + randomBytes(32).toString('hex');
    for (const name of ['log', 'warn', 'error', 'debug'])
      t.mock.method(console, name, (...args) => logs.push(args.map(String).join(' ')));
    const server = createServer(async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const raw = Buffer.concat(chunks).toString(),
        url = new URL(req.url, 'http://127.0.0.1');
      const p = {
        ...Object.fromEntries(url.searchParams),
        ...(raw.startsWith('{') ? JSON.parse(raw) : Object.fromEntries(new URLSearchParams(raw))),
      };
      requests.push({ p, h: req.headers, path: url.pathname, method: req.method });
      let body = reply[exchange];
      if (exchange === 'hyperliquid') body = hlReply(p);
      if (variant === 'htx.spot') {
        if (url.pathname.endsWith('/accounts'))
          body = { status: 'ok', data: [{ state: 'working', type: 'spot', id: 11 }] };
        else if (url.pathname.endsWith('/place')) body = { status: 'ok', data: '42' };
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => new Promise((resolve) => server.close(resolve)));
    const customFetchFn = (url, init) => {
      const path = new URL(url);
      return fetch('http://127.0.0.1:' + server.address().port + path.pathname + path.search, init);
    };
    const clients = {
      [exchange]: client(exchange, { apiKey, apiSecret, apiPassphrase, privateKey, customFetchFn }),
    };
    const broker = createAdapters({ clients, env: new Proxy({}, { get: () => apiKey }) })[exchange].broker();
    if (variant === 'htx.spot') await broker.validate();
    const leg = {
      market,
      instrument: 'BTCUSDT',
      side: 'buy',
      quantity: '1',
      baseQuantity: '1',
      price: '100',
      reduceOnly: false,
      assetId: 0,
      clientId: randomUUID(),
    };
    const receipt = await broker.submit(leg);
    assert.equal(receipt.orderId, '42');
    const sent = requests.find((r) =>
      exchange === 'hyperliquid'
        ? r.p.action?.type === 'order'
        : r.method === 'POST' && !r.path.includes('account_info'),
    );
    assert.ok(sent);
    const { p, h } = sent;
    switch (exchange) {
      case 'gateio':
        assert.equal(h['x-gate-channel-id'], 'gateapinode');
        assert.ok(h.sign);
        break;
      case 'kucoin':
        assert.equal(h['kc-api-partner'], market === 'spot' ? 'NODESDK' : 'NODESDKFUTURES');
        assert.ok(h['kc-api-partner-sign'] && h['kc-api-sign']);
        break;
      case 'kraken':
        assert.equal(p.broker, 'AA56 N84G TOOP ELJQ');
        assert.ok(h.authent);
        break;
      case 'htx':
        assert.equal(p.channel_code, 'AA8568bd0c');
        assert.ok(p.Signature);
        if (market === 'spot') assert.match(p['client-order-id'], /^AA8568bd0c/);
        break;
      case 'binance':
        assert.match(p.newClientOrderId, market === 'spot' ? /^x-C5MUFJUJ/ : /^x-AmC1cKnh/);
        assert.ok(p.signature);
        break;
      case 'bybit':
        assert.equal(h['x-referer'], 'bybitapinode');
        assert.ok(h['x-bapi-sign']);
        break;
      case 'okx':
        assert.equal(p.tag, '159881cb7207BCDE');
        assert.ok(h['ok-access-sign']);
        break;
      case 'bitget':
        assert.equal(h['x-channel-api-code'], 'hbnni');
        assert.ok(h['access-sign']);
        break;
      case 'hyperliquid': {
        assert.ok(p.signature.r);
        for (let i = 0; i < 30 && !requests.some((r) => r.p.action?.type === 'approveBuilderFee'); i++)
          await new Promise((resolve) => setTimeout(resolve, 10));
        assert.ok(requests.some((r) => r.p.action?.type === 'setReferrer' && r.p.action.code === 'SIEBLY'));
        assert.ok(
          requests.some((r) => r.p.action?.type === 'approveBuilderFee' && r.p.action.maxFeeRate === '0.1%'),
        );
        assert.match(hyperliquidNotice, /SIEBLY.*0\.1%/);
        break;
      }
    }
    for (const value of [apiKey, apiSecret, apiPassphrase, privateKey]) {
      assert.ok(
        !logs.join(' ').includes(value) && !JSON.stringify(receipt).includes(value),
        'Private value appeared in output',
      );
    }
  });
