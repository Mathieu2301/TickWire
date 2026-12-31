import { afterEach, describe, expect, it, vi } from 'vitest';
import { defineProvider, instrument, type ProviderDefinition } from '../../src/index.js';

const file = new URL('../../examples/plugin-hyperliquid-candles.mjs', import.meta.url);
const source: ProviderDefinition = (await import(file.href)).default;
const provider = defineProvider(source);
const hour = 3_600_000;
const start = Date.UTC(2026, 9, 10);
const observedAt = start + 3 * hour - 1000;

function snapshot() {
  const candles = [0, 1, 2].map((i) => ({
    time: (start + i * hour) / 1000, open: 100, high: 102, low: 98, close: 101, volume: i,
  }));
  return {
    resource: 'hyperliquid.chart', state: 'available', freshness: 'observed', observedAt,
    data: { market: 'perp:0', interval: '1h', at: observedAt, candles },
  };
}

function mockChart(value: unknown, status = 200) {
  vi.spyOn(Date, 'now').mockReturnValue(observedAt + 2000);
  const request = vi.fn(async (_url: URL, _options: RequestInit) => Response.json(value, { status }));
  vi.stubGlobal('fetch', request);
  return request;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('Hyperliquid candle plugin', () => {
  it('converts seconds before range filtering and keeps a forming bar open across rollover', async () => {
    const request = mockChart(snapshot());
    const candles = await provider.getCandles('BTC/USD', '1h', { from: start + hour, limit: 2 });
    expect(candles.map((c) => [c.time, c.closed, c.volume])).toEqual([
      [start + hour, true, 1], [start + 2 * hour, false, 2],
    ]);
    const [url, options] = request.mock.calls[0]!;
    expect(url.href).toBe('https://www.bitpont.com/api/v1/read/hyperliquid.chart?kind=perp&market=perp%3A0&interval=1h');
    expect(options.redirect).toBe('error');
  });

  it('maps ETH separately and forwards cancellation', async () => {
    const chart = snapshot();
    chart.data.market = 'perp:1';
    const request = mockChart(chart);
    const abort = new AbortController();
    await provider.getCandles('ETH/USD', '1h', { signal: abort.signal });
    const [url, options] = request.mock.calls[0]!;
    expect(url.searchParams.get('market')).toBe('perp:1');
    abort.abort();
    expect(options.signal?.aborted).toBe(true);
  });

  it('rejects unsupported instruments and intervals before fetching', async () => {
    const request = mockChart(snapshot());
    for (const input of ['BTC/USDT', instrument('BTC/USD', { assetClass: 'forex' }), instrument('BTC/USD', { native: 'spot:0' })]) {
      await expect(provider.getCandles(input, '1h')).rejects.toThrow();
    }
    await expect(provider.getCandles('BTC/USD', '1m')).rejects.toThrow();
    expect(request).not.toHaveBeenCalled();
  });

  it.each([206, 429, 503])('stops after one HTTP %i response', async (status) => {
    const request = mockChart(snapshot(), status);
    await expect(provider.getCandles('BTC/USD', '1h')).rejects.toThrow(`HTTP ${status}`);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('rejects mismatched, stale or incomplete chart data', async () => {
    const good = snapshot();
    const row = good.data.candles[2]!;
    const bad = [
      { ...good, observedAt: observedAt - 180_000, data: { ...good.data, at: observedAt - 180_000 } },
      { ...good, partial: true },
      ...[{ market: 'perp:1' }, { interval: '4h' }, { stale: true }, { candles: [] },
        { candles: [good.data.candles[0], row] }, { candles: [{ ...row, high: 97 }] },
        { candles: [{ ...row, volume: null }] }].map((change) => ({ ...good, data: { ...good.data, ...change } })),
    ];
    for (const value of bad) {
      mockChart(value);
      await expect(provider.getCandles('BTC/USD', '1h')).rejects.toThrow();
    }
  });
});
