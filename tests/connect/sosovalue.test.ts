import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createProvider, instrument, loadPlugin, NotSupportedError, unregisterProvider } from '../../src/index.js';

const request = vi.fn<typeof fetch>();
const url = (index: number) => new URL(String(request.mock.calls[index]![0]));
const bar = (trade_date: string) => ({ trade_date, open: '10.25', high: '11', low: '9.50', close: '10', volume: '12.75' });
const page = (candles: unknown[], next_cursor?: string) =>
  Response.json({ code: 0, data: { candles, has_more: !!next_cursor }, pagination: { next_cursor } });

beforeEach(async () => {
  vi.stubEnv('SOSO_API_KEY', 'test-only');
  vi.stubGlobal('fetch', request);
  await loadPlugin('examples/plugin-sosovalue-candles.mjs');
});

afterEach(() => {
  unregisterProvider('sosovalue');
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  request.mockReset();
});

describe('SoSoValue daily candle plugin', () => {
  it('rounds a partial first day up, follows the ascending date cursor and includes the last day', async () => {
    const provider = createProvider('sosovalue');
    const signal = new AbortController().signal;
    request.mockResolvedValueOnce(page([bar('2026-06-05')], '2026-06-08')).mockResolvedValueOnce(page([bar('2026-06-08')]));
    const candles = await provider.getCandles('AAPL', '1d', { from: '2026-06-04T00:00:00.001Z', to: '2026-06-08', signal });
    expect(candles.map((c) => c.time)).toEqual([Date.parse('2026-06-05'), Date.parse('2026-06-08')]);
    expect(candles[0]).toMatchObject({ open: 10.25, high: 11, low: 9.5, close: 10, volume: 12.75, closed: true });
    expect(url(0).origin + url(0).pathname).toBe('https://openapi.sosovalue.com/openapi/v3/instruments/AAPL.US/candles');
    expect(Object.fromEntries(url(0).searchParams)).toEqual({
      interval: '1d', adjust: 'unadjusted', price_type: 'official_close', order: 'asc', from: '2026-06-05', to: '2026-06-08', limit: '2000',
    });
    expect(url(1).searchParams.get('from')).toBe('2026-06-08');
    expect(request.mock.calls[1]![1]).toEqual({ headers: { 'x-soso-api-key': 'test-only' }, redirect: 'error', signal });
  });

  it('pages backwards until the latest requested bars are final, then lets TickWire sort them', async () => {
    request.mockResolvedValueOnce(page([{ ...bar('2026-06-09'), provisional: true }, bar('2026-06-08')], '2026-06-05'))
      .mockResolvedValueOnce(page([bar('2026-06-05')], '2026-06-04'));
    const candles = await createProvider('sosovalue').getCandles('AAPL.US', '1d', { to: '2026-06-09', limit: 2 });
    expect(candles.map((c) => c.time)).toEqual([Date.parse('2026-06-05'), Date.parse('2026-06-08')]);
    expect(request).toHaveBeenCalledTimes(2);
    expect(url(0).pathname).toContain('/AAPL.US/');
    expect(Object.fromEntries(url(1).searchParams)).toMatchObject({ order: 'desc', to: '2026-06-05', limit: '1' });
    expect(url(1).searchParams.has('from')).toBe(false);
  });

  it('rejects unsupported requests, empty keys and cancelled requests before contacting the API', async () => {
    const provider = createProvider('sosovalue');
    expect(provider.nativeSymbol(instrument('BRK-B', { native: 'BRK.B.US' }))).toBe('BRK.B.US');
    expect(() => provider.streamCandles('AAPL', '1d')).toThrow(NotSupportedError);
    await expect(provider.getCandles('BTC/USD', '1d')).rejects.toThrow('US stock');
    await expect(provider.getCandles('AAPL', '1h')).rejects.toThrow(NotSupportedError);
    await expect(provider.getCandles('AAPL', '1d', { signal: AbortSignal.abort() })).rejects.toMatchObject({ name: 'AbortError' });
    vi.stubEnv('SOSO_API_KEY', '');
    await expect(provider.getCandles('AAPL', '1d')).rejects.toThrow('SOSO_API_KEY');
    expect(request).not.toHaveBeenCalled();
  });

  it('rejects malformed pages and stalled cursors, and never echoes an HTTP error body', async () => {
    const get = () => createProvider('sosovalue').getCandles('AAPL', '1d', { to: '2026-06-05' });
    request.mockResolvedValueOnce(page([], '2026-06-05')).mockResolvedValueOnce(page([bar('2026-02-30')]))
      .mockResolvedValueOnce(page([], '2026-02-30'))
      .mockResolvedValueOnce(Response.json({ code: 0, data: { candles: [], has_more: true } }))
      .mockResolvedValueOnce(page([{ ...bar('2026-06-05'), volume: null }]))
      .mockResolvedValueOnce(new Response('test-only', { status: 403 }));
    await expect(get()).rejects.toThrow('Invalid date cursor');
    await expect(get()).rejects.toThrow('Invalid trade_date');
    await expect(get()).rejects.toThrow('Invalid date cursor');
    await expect(get()).rejects.toThrow('Missing date cursor');
    await expect(get()).rejects.toThrow('Invalid candle value');
    await expect(get()).rejects.toThrow(/^sosovalue: HTTP 403$/);
  });
});
