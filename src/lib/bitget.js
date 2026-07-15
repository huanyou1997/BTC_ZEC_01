/* =====================================================================
   bitget.js — Bitget v2 合约公开行情 (主数据源, REST 播种)
   经 /bitget 反向代理 → api.bitget.com。实时推送在 ws.js (Bitget WS)。
   纯只读; 核心(ticker/candles)失败抛错, 其余降级。
   ===================================================================== */
const BG = "/bitget";
const PT = "usdt-futures";
const GRAN = { "30m": "30m", "1h": "1H", "4h": "4H", "1D": "1D", "1W": "1W" };

/* 2h 由 1h 本地确定性合成 (双数UTC小时对齐), 不依赖交易所是否提供 2H 粒度 */
export function aggregateCandles(candles, groupMs) {
  const out = [];
  for (const k of candles) {
    const t = Math.floor(k.t / groupMs) * groupMs;
    const g = out[out.length - 1];
    if (g && g.t === t) { g.h = Math.max(g.h, k.h); g.l = Math.min(g.l, k.l); g.c = k.c; g.v += k.v || 0; }
    else out.push({ t, o: k.o, h: k.h, l: k.l, c: k.c, v: k.v || 0 });
  }
  return out;
}

async function bgGet(path) {
  const res = await fetch(`${BG}${path}`, { headers: { Accept: "application/json" } });
  if (!res.ok) throw new Error(`Bitget HTTP ${res.status}`);
  const j = await res.json();
  if (j.code !== undefined && j.code !== "00000" && j.code !== 0) throw new Error(`Bitget ${j.code} ${j.msg || ""}`);
  return j.data;
}

export function normBitgetTicker(d0) {
  const d = Array.isArray(d0) ? d0[0] : d0;
  const lastP = +d.lastPr, open24h = +d.open24h;
  const change = open24h > 0 ? (lastP - open24h) / open24h : (+d.change24h || 0);
  return {
    last: lastP, high: +d.high24h, low: +d.low24h, change,
    vol: +d.baseVolume || 0, volVal: +d.quoteVolume || 0,
    oi: +d.holdingAmount || 0, bid: +d.bidPr || 0, ask: +d.askPr || 0, t: +d.ts || Date.now(),
    funding: (d.fundingRate !== undefined && d.fundingRate !== "") ? { rate: +d.fundingRate, nextTime: +d.nextFundingTime || 0 } : null,
  };
}
export function normBitgetCandles(data) {
  return (data || [])
    .map((r) => ({ t: +r[0], o: +r[1], h: +r[2], l: +r[3], c: +r[4], v: +r[5] }))
    .filter((k) => isFinite(k.o) && isFinite(k.c))
    .sort((a, b) => a.t - b.t);
}
export function normBitgetBook(d) {
  const bids = (d.bids || []).map((r) => [+r[0], +r[1]]).filter((r) => isFinite(r[0])).sort((a, b) => b[0] - a[0]);
  const asks = (d.asks || []).map((r) => [+r[0], +r[1]]).filter((r) => isFinite(r[0])).sort((a, b) => a[0] - b[0]);
  return { bids, asks };
}
export function normBitgetFills(data) {
  let b = 0, s = 0;
  for (const t of data || []) {
    const sz = +t.size || 0, side = (t.side || "").toLowerCase();
    if (side === "buy") b += sz; else if (side === "sell") s += sz;
  }
  return b + s > 0 ? { buy: b, sell: s } : null;
}

export async function fetchBitgetSeed(tf, sym = "BTCUSDT") {
  if (tf === "2h") {
    const seed = await fetchBitgetSeed("1h", sym);
    return { ...seed, candles: aggregateCandles(seed.candles, 2 * 3600 * 1000).slice(-200) };
  }
  if (tf === "8h") {
    const seed = await fetchBitgetSeed("4h", sym);
    return { ...seed, candles: aggregateCandles(seed.candles, 8 * 3600 * 1000).slice(-200) };
  }
  const gran = GRAN[tf] || "4H";
  const q = `symbol=${sym}&productType=${PT}`;
  const [tk, ck, bk, fl] = await Promise.allSettled([
    bgGet(`/api/v2/mix/market/ticker?${q}`),
    bgGet(`/api/v2/mix/market/candles?${q}&granularity=${gran}&limit=200`),
    bgGet(`/api/v2/mix/market/merge-depth?${q}&limit=1000`).catch(() => bgGet(`/api/v2/mix/market/orderbook?${q}&limit=200`)).catch(() => bgGet(`/api/v2/mix/market/merge-depth?${q}&limit=50`)),  // 深度级联: 远端巨墙需要更宽的簿
    bgGet(`/api/v2/mix/market/fills?${q}&limit=100`),
  ]);
  const val = (r) => (r.status === "fulfilled" ? r.value : null);
  const tkD = val(tk), ckD = val(ck), bkD = val(bk), flD = val(fl);
  if (!tkD || !ckD) {
    const why = [tk, ck].filter((x) => x.status === "rejected").map((x) => x.reason && x.reason.message).join("; ");
    throw new Error("Bitget 核心行情获取失败 (可能跨域/地区受限, 见 README): " + (why || "未知"));
  }
  return {
    ticker: normBitgetTicker(tkD),
    candles: normBitgetCandles(ckD),
    book: bkD ? normBitgetBook(bkD) : { bids: [], asks: [] },
    taker: flD ? normBitgetFills(flD) : null,
  };
}

export async function fetchBitgetCandles(tf, limit = 80, sym = "BTCUSDT") {
  if (tf === "2h") {
    const oneH = await fetchBitgetCandles("1h", Math.min(1000, limit * 2 + 2), sym);
    return aggregateCandles(oneH, 2 * 3600 * 1000).slice(-limit);
  }
  if (tf === "8h") {
    const fourH = await fetchBitgetCandles("4h", Math.min(1000, limit * 2 + 2), sym);
    return aggregateCandles(fourH, 8 * 3600 * 1000).slice(-limit);
  }
  const gran = GRAN[tf] || "4H";
  const data = await bgGet(`/api/v2/mix/market/candles?symbol=${sym}&productType=${PT}&granularity=${gran}&limit=${limit}`);
  return normBitgetCandles(data);
}

