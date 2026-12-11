// Index-price OHLC bars (NOT trade prices: the dark pool publishes no tape). Pure module, no I/O except backfill().
export const INTERVALS = { "1m": 60, "5m": 300, "15m": 900, "1h": 3600 }; // seconds per bar
const MAX_BARS = 1500; // per interval, ~25 h of 1m bars; older bars are dropped

export function createKlines() {
  const bars = Object.fromEntries(Object.keys(INTERVALS).map((k) => [k, []])); // ascending by t (unix seconds)

  // Fold one price observation at unix time `tsSec` into every interval's current bar.
  function tick(px, tsSec) {
    if (!(px > 0)) return;
    for (const [k, sec] of Object.entries(INTERVALS)) {
      const arr = bars[k], t = Math.floor(tsSec / sec) * sec, last = arr[arr.length - 1];
      if (last && last.t === t) { last.h = Math.max(last.h, px); last.l = Math.min(last.l, px); last.c = px; }
      else if (!last || t > last.t) { arr.push({ t, o: px, h: px, l: px, c: px }); if (arr.length > MAX_BARS) arr.shift(); }
      // t < last.t (clock went backwards): ignore
    }
  }

  // Seed history; rows are Binance kline arrays [openTimeMs, o, h, l, c, ...]. Live ticks already
  // stored for the same bar keep their close/high/low merged on top of the REST bar.
  function backfill(interval, rows) {
    const live = new Map(bars[interval].map((b) => [b.t, b]));
    const hist = rows.map((r) => ({ t: Math.floor(r[0] / 1000), o: +r[1], h: +r[2], l: +r[3], c: +r[4] })).filter((b) => b.o > 0 && b.t >= 0);
    const out = new Map(hist.map((b) => [b.t, b]));
    for (const [t, b] of live) {
      const h = out.get(t);
      out.set(t, h ? { t, o: h.o, h: Math.max(h.h, b.h), l: Math.min(h.l, b.l), c: b.c } : b);
    }
    bars[interval] = [...out.values()].sort((a, b) => a.t - b.t).slice(-MAX_BARS);
  }

  const get = (interval, limit) => (bars[interval] || []).slice(-Math.max(1, Math.min(MAX_BARS, limit | 0 || 300)));
  return { tick, backfill, get };
}

// One bounded REST call per interval (4 calls total at boot). Failure is non-fatal: the chart just starts empty.
export async function backfillFromBinance(k, log = () => {}) {
  for (const interval of Object.keys(INTERVALS)) {
    try {
      const r = await fetch(`https://api.binance.com/api/v3/klines?symbol=BTCUSDT&interval=${interval}&limit=500`, { signal: AbortSignal.timeout(5000) });
      if (!r.ok) throw new Error("HTTP " + r.status);
      const rows = await r.json();
      if (!Array.isArray(rows)) throw new Error("unexpected payload");
      k.backfill(interval, rows);
      log("klines backfilled", interval, rows.length);
    } catch (e) { log("klines backfill failed", interval, e.message); }
  }
}
