// Optional, read-only plugin: Kraken and Coinbase public candles and quotes through the Siebly SDKs.
// No API key is needed. See docs/providers.md for installation and registration.
import { AsyncLocalStorage } from 'node:async_hooks';
import { SpotClient, type CustomFetch, type SpotAssetTickerInfo, type SpotGetOHLCParams } from '@siebly/kraken-api';
import { CBExchangeClient } from 'coinbase-api';
import {
  NetworkError,
  NotSupportedError,
  ProviderError,
  RateLimitError,
  RateLimiter,
  registerProvider,
  systemClock,
  type Clock,
  type FetchLike,
  type Instrument,
  type ProviderDefinition,
  type SourceCandle,
  type TickwirePlugin,
  type Timeframe,
} from 'tickwire';

type KrakenInterval = NonNullable<SpotGetOHLCParams['interval']>;
type CoinbaseCandlesParams = Parameters<CBExchangeClient['getProductCandles']>[0];

const KRAKEN = 'kraken-siebly';
const COINBASE = 'coinbase-siebly';
const KRAKEN_INTERVALS = new Map<Timeframe, KrakenInterval>([
  ['1m', 1], ['5m', 5], ['15m', 15], ['30m', 30], ['1h', 60], ['4h', 240], ['1d', 1440], ['1w', 10080], ['15d', 21600],
]);
const COINBASE_GRANULARITIES = new Map<Timeframe, number>([
  ['1m', 60], ['5m', 300], ['15m', 900], ['1h', 3600], ['6h', 21600], ['1d', 86400],
]);
const COINBASE_PAGE = 300;

export interface SieblyPluginOptions {
  fetch?: FetchLike;
  clock?: Clock;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function number(value: unknown, field: string, provider: string): number {
  const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN;
  if (!Number.isFinite(n)) throw new ProviderError(`Unexpected ${field} in ${provider} payload`, { provider });
  return n;
}

function timestamp(value: unknown, provider: string): number {
  const ms = typeof value === 'string' ? Date.parse(value) : NaN;
  if (!Number.isFinite(ms)) throw new ProviderError(`Unexpected time in ${provider} payload`, { provider });
  return ms;
}

function symbol(inst: Instrument, provider: string, separator: string): string {
  if (inst.native) return inst.native;
  if (inst.assetClass !== 'crypto') {
    throw new NotSupportedError(`${provider}: only crypto pairs are available (got ${inst.symbol})`, { provider });
  }
  return `${inst.base}${separator}${inst.quote}`;
}

/** Create the two providers. Public endpoints only: the SDK clients are created without credentials. */
export function createSieblyPlugin(options: SieblyPluginOptions = {}): TickwirePlugin {
  const fetchImpl: FetchLike = options.fetch ?? ((url, init) => fetch(url, init));
  const clock = options.clock ?? systemClock;
  const context = new AsyncLocalStorage<AbortSignal | undefined>();

  function transport(provider: string, limiter: RateLimiter): CustomFetch {
    return async (url, init) => {
      if (init.method !== 'GET') throw new NotSupportedError(`${provider}: this plugin is read-only`, { provider });
      const signal = context.getStore();
      signal?.throwIfAborted();
      await limiter.acquire(1, signal);
      signal?.throwIfAborted();

      const controller = new AbortController();
      const onAbort = () => controller.abort(signal?.reason);
      signal?.addEventListener('abort', onAbort, { once: true });
      const timer = setTimeout(
        () => controller.abort(new NetworkError(`${provider}: request timed out after 10000 ms`, { provider })),
        10_000,
      );
      let response: Response;
      let text: string;
      try {
        response = await fetchImpl(url, { method: 'GET', headers: init.headers, signal: controller.signal });
        text = await response.text();
      } catch (error) {
        if (controller.signal.aborted) throw controller.signal.reason;
        throw new NetworkError(`${provider}: request failed (${error instanceof Error ? error.message : String(error)})`, {
          provider,
          cause: error,
        });
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
      }

      let body: unknown;
      try {
        body = JSON.parse(text);
      } catch {
        if (response.ok) throw new ProviderError(`${provider}: expected a JSON response`, { provider, status: response.status });
      }
      const krakenErrors =
        provider === KRAKEN && isRecord(body) && Array.isArray(body.error) && body.error.length > 0
          ? body.error.map(String).join('; ')
          : undefined;
      if (response.status === 429 || (krakenErrors !== undefined && /rate limit|too many requests/i.test(krakenErrors))) {
        throw new RateLimitError(`${provider}: ${krakenErrors ?? 'rate limited (HTTP 429)'}`, { provider });
      }
      if (krakenErrors !== undefined) {
        throw new ProviderError(`${provider}: ${krakenErrors}`, {
          provider,
          code: krakenErrors.split(':')[0] ?? krakenErrors,
        });
      }
      if (!response.ok) {
        const detail = isRecord(body) && typeof body.message === 'string' ? ` ${body.message}` : '';
        throw new ProviderError(`${provider}: HTTP ${response.status}${detail}`, { provider, status: response.status });
      }
      return { status: response.status, statusText: response.statusText, headers: response.headers, text: async () => text };
    };
  }

  const kraken = new SpotClient({
    customFetchFn: transport(KRAKEN, new RateLimiter({ capacity: 3, refillPerSecond: 1 }, clock)),
  });
  const coinbase = new CBExchangeClient({
    customFetchFn: transport(COINBASE, new RateLimiter({ capacity: 10, refillPerSecond: 8 }, clock)),
  });

  const krakenProvider: ProviderDefinition = {
    id: KRAKEN,
    timeframes: [...KRAKEN_INTERVALS.keys()],
    maxHistoryCandles: 720,
    clock,
    nativeSymbol: (inst) => symbol(inst, KRAKEN, '/'),
    getCandles: (inst, timeframe, query) =>
      context.run(query.signal, async () => {
        const pair = symbol(inst, KRAKEN, '/');
        const interval = KRAKEN_INTERVALS.get(timeframe);
        if (interval === undefined) throw new NotSupportedError(`${KRAKEN}: timeframe ${timeframe} is not supported`, { provider: KRAKEN });
        const { result } = await kraken.getCandles({ pair, interval });
        if (!isRecord(result)) throw new ProviderError(`${KRAKEN}: unexpected OHLC payload`, { provider: KRAKEN });
        const key = Object.keys(result).find((k) => k !== 'last');
        const rows = key === undefined ? undefined : result[key];
        if (!Array.isArray(rows)) throw new ProviderError(`${KRAKEN}: unexpected OHLC payload`, { provider: KRAKEN });
        // [time (s), open, high, low, close, vwap, volume, count]
        return rows.map(([time, open, high, low, close, , volume]) => ({
          time: number(time, 'time', KRAKEN) * 1000,
          open: number(open, 'open', KRAKEN),
          high: number(high, 'high', KRAKEN),
          low: number(low, 'low', KRAKEN),
          close: number(close, 'close', KRAKEN),
          volume: number(volume, 'volume', KRAKEN),
        }));
      }),
    getQuote: (inst, options = {}) =>
      context.run(options.signal, async () => {
        const { result } = await kraken.getTicker({ pair: symbol(inst, KRAKEN, '/') });
        if (!isRecord(result)) throw new ProviderError(`${KRAKEN}: unexpected ticker payload`, { provider: KRAKEN });
        const t: SpotAssetTickerInfo | undefined = Object.values(result)[0];
        if (!isRecord(t) || !Array.isArray(t.a) || !Array.isArray(t.b) || !Array.isArray(t.c)) {
          throw new ProviderError(`${KRAKEN}: unexpected ticker payload`, { provider: KRAKEN });
        }
        return {
          instrument: inst,
          time: clock.now(), // Kraken's ticker carries no timestamp.
          ask: number(t.a[0], 'ask', KRAKEN),
          askSize: number(t.a[2], 'ask lot volume', KRAKEN),
          bid: number(t.b[0], 'bid', KRAKEN),
          bidSize: number(t.b[2], 'bid lot volume', KRAKEN),
          last: number(t.c[0], 'last', KRAKEN),
        };
      }),
  };

  const coinbaseProvider: ProviderDefinition = {
    id: COINBASE,
    timeframes: [...COINBASE_GRANULARITIES.keys()],
    clock,
    nativeSymbol: (inst) => symbol(inst, COINBASE, '-'),
    getCandles: (inst, timeframe, { from, to, limit, signal }) =>
      context.run(signal, async () => {
        const product = encodeURIComponent(symbol(inst, COINBASE, '-'));
        const supported = COINBASE_GRANULARITIES.get(timeframe);
        if (supported === undefined) {
          throw new NotSupportedError(`${COINBASE}: timeframe ${timeframe} is not supported`, { provider: COINBASE });
        }
        const granularity: number = supported;
        const step = granularity * 1000;
        const out = new Map<number, SourceCandle>();

        async function page(start: number, end: number): Promise<SourceCandle[]> {
          signal?.throwIfAborted();
          const params: CoinbaseCandlesParams = {
            product_id: product,
            granularity,
            start: new Date(start).toISOString(),
            end: new Date(end).toISOString(),
          };
          const rows: unknown = await coinbase.getProductCandles(params);
          if (!Array.isArray(rows)) throw new ProviderError(`${COINBASE}: unexpected candles payload`, { provider: COINBASE });
          const candles: SourceCandle[] = [];
          for (const row of rows) {
            // [time (s), low, high, open, close, volume]
            if (!Array.isArray(row) || row.length < 6) {
              throw new ProviderError(`${COINBASE}: unexpected candle row`, { provider: COINBASE });
            }
            const time = number(row[0], 'time', COINBASE) * 1000;
            const candle: SourceCandle = {
              time,
              low: number(row[1], 'low', COINBASE),
              high: number(row[2], 'high', COINBASE),
              open: number(row[3], 'open', COINBASE),
              close: number(row[4], 'close', COINBASE),
              volume: number(row[5], 'volume', COINBASE),
            };
            if (time >= start && time <= end && time <= to && (from === undefined || time >= from)) candles.push(candle);
          }
          candles.sort((a, b) => a.time - b.time);
          for (const c of candles) out.set(c.time, c);
          return candles;
        }

        if (from !== undefined) {
          for (let start = Math.ceil(from / step) * step; start <= to && out.size < limit; ) {
            const n = Math.min(COINBASE_PAGE, limit - out.size);
            await page(start, Math.min(to, start + (n - 1) * step));
            start += n * step;
          }
        } else {
          let end = Math.floor(to / step) * step;
          while (out.size < limit) {
            const n = Math.min(COINBASE_PAGE, limit - out.size);
            const start = end - (n - 1) * step;
            const candles = await page(start, end);
            if (candles.length === 0) break; // Before listing, as in the built-in provider.
            end = candles[0]!.time - step;
            if (end < 0) break;
          }
        }
        return [...out.values()];
      }),
    getQuote: (inst, options = {}) =>
      context.run(options.signal, async () => {
        const product_id = encodeURIComponent(symbol(inst, COINBASE, '-'));
        const [book, ticker]: unknown[] = await Promise.all([
          coinbase.getProductBook({ product_id, level: 1 }),
          coinbase.getProductTicker({ product_id }),
        ]);
        if (!isRecord(book) || !Array.isArray(book.bids) || !Array.isArray(book.asks) || !isRecord(ticker)) {
          throw new ProviderError(`${COINBASE}: unexpected book/ticker payload`, { provider: COINBASE });
        }
        const bid: unknown = book.bids[0];
        const ask: unknown = book.asks[0];
        if (!Array.isArray(bid) || !Array.isArray(ask)) throw new ProviderError(`${COINBASE}: empty order book`, { provider: COINBASE });
        return {
          instrument: inst,
          time: timestamp(typeof book.time === 'string' ? book.time : ticker.time, COINBASE),
          bid: number(bid[0], 'bid', COINBASE),
          bidSize: number(bid[1], 'bid size', COINBASE),
          ask: number(ask[0], 'ask', COINBASE),
          askSize: number(ask[1], 'ask size', COINBASE),
          last: number(ticker.price, 'price', COINBASE),
        };
      }),
  };

  return { providers: [krakenProvider, coinbaseProvider] };
}

const plugin = createSieblyPlugin();

/** Register both providers without changing the built-in `kraken` and `coinbase` providers. */
export function registerSieblyProviders(): string[] {
  return (plugin.providers ?? []).map((provider) => registerProvider(provider));
}

export default plugin;
