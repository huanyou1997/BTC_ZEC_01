/* ============================================================
   Binance USDⓈ-M 备援数据源 (仅行情: K线/Ticker/盘口/OI)
   经 /binancef 代理; 部分地区(含美区)受限时抛错 → api 层降级
   ============================================================ */
const BASE = "/binancef";
const IV = { "30m": "30m", "1h": "1h", "2h": "2h", "4h": "4h", "8h": "8h", "1D": "1d", "1W": "1w" };

async function jget(path) {
  const r = await fetch(`${BASE}${path}`, { cache: "no-store" });
  if (!r.ok) throw new Error(`binance ${r.status}`);
  return r.json();
}

/* 纯映射, 可单测 */
export function mapBinanceKlines(arr) {
  return (arr || []).map((k) => ({ t: +k[0], o: +k[1], h: +k[2], l: +k[3], c: +k[4], v: +k[5] }));
}
export function mapBinanceTicker(t24, bt, oi) {
  return {
    last: +t24.lastPrice, high: +t24.highPrice, low: +t24.lowPrice,
    change: +t24.priceChangePercent / 100, vol: +t24.volume,
    oi: oi && isFinite(+oi.openInterest) ? +oi.openInterest : 0,
    bid: bt ? +bt.bidPrice : +t24.lastPrice, ask: bt ? +bt.askPrice : +t24.lastPrice, t: Date.now(),
  };
}
export function mapBinanceDepth(d) {
  const n = (rows) => (rows || []).map(([p, q]) => [+p, +q]);
  return { bids: n(d.bids), asks: n(d.asks) };
}

export async function fetchBinanceCandles(tf, limit = 80, sym = "BTCUSDT") {
  const iv = IV[tf]; if (!iv) throw new Error(`binance 不支持级别 ${tf}`);
  return mapBinanceKlines(await jget(`/fapi/v1/klines?symbol=${sym}&interval=${iv}&limit=${limit}`));
}
export async function fetchBinanceSeed(tf, sym = "BTCUSDT") {
  const [kl, t24, bt, dep, oi] = await Promise.all([
    jget(`/fapi/v1/klines?symbol=${sym}&interval=${IV[tf] || "1h"}&limit=200`),
    jget(`/fapi/v1/ticker/24hr?symbol=${sym}`),
    jget(`/fapi/v1/ticker/bookTicker?symbol=${sym}`).catch(() => null),
    jget(`/fapi/v1/depth?symbol=${sym}&limit=100`),
    jget(`/fapi/v1/openInterest?symbol=${sym}`).catch(() => null),
  ]);
  return { ticker: mapBinanceTicker(t24, bt, oi), candles: mapBinanceKlines(kl), book: mapBinanceDepth(dep), src: "binance" };
}
