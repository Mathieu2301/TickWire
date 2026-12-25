// A historical REST source as a plugin. Set SOSO_API_KEY in your environment.
//   tickwire candles sosovalue AAPL 1d --since 1y --plugin examples/plugin-sosovalue-candles.mjs
// https://sosovalue.com/developer/docs/reference/v3-candles
const DAY = 86_400_000;
const date = (ms) => new Date(ms).toISOString().slice(0, 10);

function nativeSymbol({ assetClass, quote, symbol, native }) {
  const ref = native ?? (symbol.endsWith('.US') ? symbol : `${symbol}.US`);
  if (assetClass !== 'stock' || quote !== 'USD' || !/^[A-Z0-9_-]+(?:\.[A-Z0-9_-]+)*\.US$/.test(ref)) {
    throw new Error('Expected a US stock ticker such as AAPL or AAPL.US');
  }
  return ref;
}

function decimal(value) {
  if (typeof value !== 'string' || !value.trim() || !Number.isFinite(Number(value))) throw new Error('Invalid candle value');
  return Number(value);
}

async function fetchPage(url, key, signal) {
  const response = await fetch(url.href, { headers: { 'x-soso-api-key': key }, redirect: 'error', signal });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const { code, data, pagination } = await response.json();
  if (code !== 0 || !Array.isArray(data?.candles)) throw new Error('Invalid candle response');
  const next = pagination?.next_cursor;
  if (!next && data.has_more) throw new Error('Missing date cursor');
  return { rows: data.candles, next };
}

function addFinalBars(candles, rows) {
  for (const row of rows) {
    if (row.provisional) continue;
    const time = Date.parse(row.trade_date);
    if (!Number.isFinite(time) || date(time) !== row.trade_date) throw new Error('Invalid trade_date');
    candles.set(time, {
      time, open: decimal(row.open), high: decimal(row.high), low: decimal(row.low),
      close: decimal(row.close), volume: decimal(row.volume), closed: true,
    });
  }
}

function advance(params, next, to) {
  // v3 computes the next inclusive boundary. Keep it intact, even across non-trading days.
  const side = params.get('order') === 'desc' ? 'to' : 'from';
  const previous = Date.parse(params.get(side));
  const cursor = Date.parse(next);
  if (!Number.isFinite(cursor) || date(cursor) !== next) throw new Error('Invalid date cursor');
  if (side === 'to' ? cursor >= previous : cursor <= previous) throw new Error('Invalid date cursor');
  if (cursor > to) return false;
  params.set(side, next);
  return true;
}

export default {
  id: 'sosovalue',
  timeframes: ['1d'],
  streamTimeframes: [],
  nativeSymbol,
  async getCandles(instrument, _timeframe, { from, to, limit, signal }) {
    const key = process.env.SOSO_API_KEY;
    if (!key || !/^[!-~]+$/.test(key)) throw new Error('Set SOSO_API_KEY to your API key');
    const ref = nativeSymbol(instrument);
    const url = new URL(`https://openapi.sosovalue.com/openapi/v3/instruments/${ref}/candles`);
    const params = url.searchParams;
    params.set('interval', '1d');
    params.set('adjust', 'unadjusted');
    params.set('price_type', 'official_close');
    params.set('order', from === undefined ? 'desc' : 'asc');
    params.set('to', date(to));
    // Daily bounds are inclusive. A partial first day has its midnight anchor before the requested range.
    if (from !== undefined) {
      const start = Math.ceil(from / DAY) * DAY;
      if (start > to) return [];
      params.set('from', date(start));
    }

    const candles = new Map();
    while (candles.size < limit) {
      signal?.throwIfAborted();
      params.set('limit', String(Math.min(2000, limit - candles.size)));
      const { rows, next } = await fetchPage(url, key, signal);
      addFinalBars(candles, rows);
      if (candles.size >= limit || !next || !advance(params, next, to)) break;
    }
    return [...candles.values()];
  },
};
