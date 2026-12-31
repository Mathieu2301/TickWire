import { afterEach, describe, expect, it } from 'vitest';
import plugin, { createSieblyPlugin, registerSieblyProviders } from '../../examples/plugin-siebly-kraken-coinbase.mjs';
import {
  CoinbaseProvider,
  createProvider,
  KrakenProvider,
  NotSupportedError,
  registerProvider,
  registeredProviders,
  unregisterProvider,
  type CandleQuery,
  type FetchLike,
  type InstrumentLike,
} from '../../src/index.js';
import { fixture, instantClock } from '../helpers.js';

const HOUR = 3_600_000;
const NOW = Date.UTC(2026, 11, 1, 16, 30);

afterEach(() => {
  for (const id of ['kraken-siebly', 'coinbase-siebly']) if (registeredProviders().includes(id)) unregisterProvider(id);
});

function setup(override?: (url: URL, init?: RequestInit) => Response | Promise<Response> | undefined) {
  const calls: { url: URL; method: string }[] = [];
  const clock = instantClock(NOW);
  const fetch: FetchLike = async (input, init) => {
    const url = new URL(input);
    calls.push({ url, method: init?.method ?? 'GET' });
    const custom = await override?.(url, init);
    if (custom) return custom;
    let body: unknown;
    if (url.hostname === 'api.kraken.com' && url.pathname === '/0/public/OHLC') body = fixture('kraken/ohlc-1h.json');
    else if (url.hostname === 'api.kraken.com' && url.pathname === '/0/public/Ticker') body = fixture('kraken/ticker.json');
    else if (url.hostname === 'api.exchange.coinbase.com' && url.pathname.endsWith('/candles')) {
      const start = Date.parse(url.searchParams.get('start')!);
      const end = Date.parse(url.searchParams.get('end')!);
      const step = Number(url.searchParams.get('granularity')) * 1000;
      const rows: number[][] = [];
      for (let t = Math.floor(end / step) * step; t >= start; t -= step) {
        const price = 100 + (t / step) % 20;
        rows.push([t / 1000, price - 1, price + 2, price, price + 1, 5]);
      }
      body = rows;
    } else if (url.hostname === 'api.exchange.coinbase.com' && url.pathname.endsWith('/book')) body = fixture('coinbase/book-level1.json');
    else if (url.hostname === 'api.exchange.coinbase.com' && url.pathname.endsWith('/ticker')) body = fixture('coinbase/ticker.json');
    else throw new Error(`unexpected request ${url}`);
    return new Response(JSON.stringify(body));
  };
  for (const provider of createSieblyPlugin({ fetch, clock }).providers ?? []) registerProvider(provider);
  return {
    calls,
    kraken: createProvider('kraken-siebly'),
    coinbase: createProvider('coinbase-siebly'),
    builtInKraken: new KrakenProvider({ fetch, clock }),
    builtInCoinbase: new CoinbaseProvider({ fetch, clock }),
  };
}

describe('Siebly Kraken and Coinbase plugin', () => {
  it('registers both providers alongside the unchanged built-ins', () => {
    expect(plugin.providers).toHaveLength(2);
    expect(registerSieblyProviders()).toEqual(['kraken-siebly', 'coinbase-siebly']);
    expect(createProvider('kraken')).toBeInstanceOf(KrakenProvider);
    expect(createProvider('coinbase')).toBeInstanceOf(CoinbaseProvider);
    const k = createProvider('kraken-siebly');
    const c = createProvider('coinbase-siebly');
    expect(k.capabilities.candleTimeframes).toEqual(createProvider('kraken').capabilities.candleTimeframes);
    expect(c.capabilities.candleTimeframes).toEqual(createProvider('coinbase').capabilities.candleTimeframes);
    expect(k.capabilities.maxHistoryCandles).toBe(720);
  });

  it('returns the same Kraken candles and quotes as the built-in provider', async () => {
    const s = setup();
    const last = (await s.builtInKraken.getCandles('BTC/USD', '1h', { limit: 3, to: NOW })).at(-1)!;
    const queries: CandleQuery[] = [
      { to: NOW, limit: 5 },
      { from: last.time - 5 * HOUR, to: last.time, limit: 3 },
      { from: last.time - 4 * HOUR, to: last.time - HOUR },
    ];
    for (const q of queries) {
      expect(await s.kraken.getCandles('BTC/USD', '1h', q)).toEqual(await s.builtInKraken.getCandles('BTC/USD', '1h', q));
    }
    const quote = await s.kraken.getQuote('BTC/USD');
    const builtInQuote = await s.builtInKraken.getQuote('BTC/USD');
    expect({ ...quote, time: NOW }).toEqual({ ...builtInQuote, time: NOW });
    expect(quote.time).toBeGreaterThanOrEqual(NOW);
    const native: InstrumentLike = { symbol: 'BTC/USD', base: 'BTC', quote: 'USD', assetClass: 'crypto', native: 'XBTUSD' };
    await s.kraken.getQuote(native);
    expect(s.calls.at(-1)!.url.searchParams.get('pair')).toBe('XBTUSD');
    expect(s.calls.every((c) => c.method === 'GET')).toBe(true);
  });

  it('returns the same Coinbase candles and quotes, including across pages', async () => {
    const s = setup();
    const end = Date.UTC(2026, 11, 1, 16);
    const queries: CandleQuery[] = [
      { to: NOW, limit: 650 },
      { from: end - 700 * HOUR + 1000, to: end + 1000, limit: 640 },
      { from: end - 3 * HOUR, to: end },
    ];
    for (const q of queries) {
      const actual = await s.coinbase.getCandles('BTC/USD', '1h', q);
      expect(actual.length).toBeGreaterThan(0);
      expect(actual).toEqual(await s.builtInCoinbase.getCandles('BTC/USD', '1h', q));
    }
    for (const c of s.calls.filter((c) => c.url.pathname.endsWith('/candles'))) {
      expect(c.url.pathname).toBe('/products/BTC-USD/candles');
      const start = Date.parse(c.url.searchParams.get('start')!);
      const end = Date.parse(c.url.searchParams.get('end')!);
      expect(Math.floor(end / HOUR) - Math.ceil(start / HOUR) + 1).toBeLessThanOrEqual(300);
    }
    expect(await s.coinbase.getQuote('BTC/USD')).toEqual(await s.builtInCoinbase.getQuote('BTC/USD'));
  });

  it('skips empty Coinbase windows in forward queries and stops at empty backward windows', async () => {
    const start = Date.UTC(2026, 10, 1);
    let n = 0;
    const s = setup((url) => {
      if (!url.pathname.endsWith('/candles')) return undefined;
      n++;
      if (n === 1) return new Response('[]');
      return undefined;
    });
    const forward = await s.coinbase.getCandles('BTC/USD', '1h', { from: start, to: start + 400 * HOUR, limit: 300 });
    expect(forward).toHaveLength(101);
    expect(forward[0]!.time).toBe(start + 300 * HOUR);
    n = 0;
    expect(await s.coinbase.getCandles('BTC/USD', '1h', { to: start, limit: 5 })).toEqual([]);
  });

  it('refuses unsupported instruments and timeframes before sending requests', async () => {
    const s = setup();
    for (const p of [s.kraken, s.coinbase]) {
      await expect(p.getCandles('AAPL', '1h')).rejects.toThrow(NotSupportedError);
      await expect(p.getQuote('AAPL')).rejects.toThrow(NotSupportedError);
      await expect(p.getCandles('BTC/USD', '7m')).rejects.toThrow(NotSupportedError);
    }
    expect(s.calls).toHaveLength(0);
  });

  it('reports exchange errors, rate limits and malformed candles', async () => {
    let response = () => new Response(JSON.stringify({ error: ['EQuery:Unknown asset pair'] }));
    const s = setup(() => response());
    await expect(s.kraken.getQuote('NOPE/USD')).rejects.toThrow(/EQuery:Unknown asset pair/);
    response = () => new Response(JSON.stringify({ error: ['EAPI:Rate limit exceeded'] }));
    await expect(s.kraken.getQuote('BTC/USD')).rejects.toMatchObject({ name: 'RateLimitError' });
    response = () => new Response(JSON.stringify({ message: 'Too Many Requests' }), { status: 429 });
    await expect(s.coinbase.getQuote('BTC/USD')).rejects.toMatchObject({ name: 'RateLimitError' });
    response = () => new Response(JSON.stringify({ message: 'NotFound' }), { status: 404 });
    await expect(s.coinbase.getQuote('NOPE/USD')).rejects.toThrow(/404 NotFound/);
    response = () => new Response(JSON.stringify([[1, 'bad', 2, 3, 4, 5]]));
    await expect(s.coinbase.getCandles('BTC/USD', '1h', { limit: 1 })).rejects.toMatchObject({ name: 'ProviderError' });
  });

  it('propagates cancellation, including in-flight requests, without cancelling concurrent requests', async () => {
    const controller = new AbortController();
    const reason = new DOMException('cancelled', 'AbortError');
    const s = setup((url, init) => {
      if (url.pathname !== '/0/public/OHLC') return undefined;
      return new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
        queueMicrotask(() => controller.abort(reason));
      });
    });
    const cancelled = s.kraken.getCandles('BTC/USD', '1h', { limit: 2, signal: controller.signal });
    const quote = s.coinbase.getQuote('BTC/USD');
    await expect(cancelled).rejects.toMatchObject({ name: 'AbortError' });
    await expect(quote).resolves.toMatchObject({ bid: 61036.64 });
    const count = s.calls.length;
    await expect(s.kraken.getQuote('BTC/USD', { signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' });
    expect(s.calls).toHaveLength(count);
  });
});
