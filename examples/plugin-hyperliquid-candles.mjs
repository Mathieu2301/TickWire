// Public BTC and ETH perpetual candles via Bitpont. No account or API key.
// tickwire candles bitpont-hl-perp BTC/USD 1h --limit 24 --plugin ./examples/plugin-hyperliquid-candles.mjs
// tickwire check-provider bitpont-hl-perp ETH/USD 1h --plugin ./examples/plugin-hyperliquid-candles.mjs
const markets = new Map([['BTC/USD', 'perp:0'], ['ETH/USD', 'perp:1']]);
const periods = { '5m': 300, '15m': 900, '1h': 3600, '4h': 14400, '1d': 86400 };
const history = 300;

export default {
  id: 'bitpont-hl-perp',
  timeframes: Object.keys(periods),
  maxHistoryCandles: history,
  pollMs: 60_000,

  async getCandles(instrument, timeframe, { signal }) {
    const market = markets.get(instrument.symbol);
    if (!market || instrument.assetClass !== 'crypto' || instrument.native !== undefined) {
      throw new Error('Use BTC/USD or ETH/USD without a native override for Hyperliquid perpetuals');
    }
    const url = new URL('https://www.bitpont.com/api/v1/read/hyperliquid.chart');
    url.searchParams.set('kind', 'perp');
    url.searchParams.set('market', market);
    url.searchParams.set('interval', timeframe);
    const timeout = globalThis.AbortSignal.timeout(10_000);
    const response = await fetch(url, {
      signal: signal ? globalThis.AbortSignal.any([signal, timeout]) : timeout,
      redirect: 'error',
    });
    if (response.status !== 200) throw new Error(`Bitpont chart returned HTTP ${response.status}`);

    const result = await response.json();
    const { data, observedAt } = result;
    const age = Date.now() - observedAt;
    const step = periods[timeframe];
    if (result.resource !== 'hyperliquid.chart' || result.state !== 'available' || result.error ||
        result.freshness !== 'observed' || result.stale || result.partial || result.isPartial || result.degraded || result.expired ||
        !Number.isSafeInteger(observedAt) || age < -5000 || age > 120_000 || data?.at !== observedAt ||
        data.market !== market || data.interval !== timeframe || data.stale || data.partial || !Array.isArray(data.candles) ||
        !data.candles.length || observedAt - data.candles.at(-1).time * 1000 >= 2 * step * 1000) {
      throw new Error('Unavailable, stale or mismatched Hyperliquid chart');
    }

    // The rolling window uses Unix seconds. TickWire trims the range and limit in milliseconds.
    return data.candles.slice(-history).map(({ time, open, high, low, close, volume }, i, rows) => {
      if (!Number.isSafeInteger(time) || time <= 0 || time % step !== 0 || time * 1000 > observedAt ||
          (i && time !== rows[i - 1].time + step) ||
          ![open, high, low, close, volume].every(Number.isFinite) || volume < 0 ||
          low <= 0 || low > Math.min(open, close) || high < Math.max(open, close)) {
        throw new Error('Invalid Hyperliquid candle or gap in chart');
      }
      // A cached observation just before rollover must not turn into a closed bar in transit.
      const closed = (time + step) * 1000 <= observedAt;
      return { time: time * 1000, open, high, low, close, volume, closed };
    });
  },
};
