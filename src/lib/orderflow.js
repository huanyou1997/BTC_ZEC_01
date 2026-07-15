/* =====================================================================
   orderflow.js — 订单流 / 大额挂单墙 引擎 (基于 Bitget 全深度盘口)
   · 大额挂单: 档位名义额的稳健离群检测 (中位数×4 或 μ+2σ 或 ≥$30万, 取大);
   · 挂单墙: 相邻档位聚簇 (交易所常拆单, 0.05% 网格内合并);
   · 持续时长: 模块级追踪器按价格桶记录首次出现时间 (挂得越久越可信,
     短命大单可能是幌骗/诱导, 面板给出提示);
   · 近端失衡: ±0.5% 带内 买/卖 名义额占比 → 趋势偏向 (±6 并入评分,
     并作为第 9 个共识因子"订单流")。
   纯计算 + 一个轻量持久化 Map (仅影响"持续时长"展示, 不影响投票)。
   ===================================================================== */
const avg = (a) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : 0);
const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));
const median = (a) => { if (!a.length) return 0; const b = [...a].sort((x, y) => x - y); const m = b.length >> 1; return b.length % 2 ? b[m] : (b[m - 1] + b[m]) / 2; };

/* --- 持续时长追踪 + 撤单侦测 --- */
const _seen = new Map();          // 价格桶 → {first, last, price, notional, side}
const _cancels = [];              // 疑似撤单事件 (展示 3 分钟)
const PURGE_MS = 90 * 1000;
const CANCEL_MIN_LIFE = 5 * 60 * 1000;   // "长寿墙"门槛: 存活≥5分钟
const CANCEL_SHOW_MS = 3 * 60 * 1000;    // 警示展示时长
function bucketKey(side, price) { const step = Math.max(price * 0.0005, price >= 1000 ? 1 : 0.01); return `${side}:${Math.round(price / step)}`; }

function trackWalls(walls, now) {
  for (const w of walls) {
    const k = bucketKey(w.side, w.price);
    const rec = _seen.get(k);
    if (rec && now - rec.last <= PURGE_MS) { rec.last = now; rec.price = w.price; rec.notional = w.notional; w.sinceMs = now - rec.first; }
    else { _seen.set(k, { first: now, last: now, price: w.price, notional: w.notional, side: w.side }); w.sinceMs = 0; }  // 新出现/重挂 → 重新计时(防幌骗)
  }
  if (_seen.size > 400) for (const [k, r] of _seen) { if (now - r.last > PURGE_MS) _seen.delete(k); }
  return walls;
}

/* 撤单扫描: 长寿墙(≥5min)刚从簿上消失(2s~4min 内), 且价格并未触及该墙
   (触及=被吃掉/成交, 不算撤单) → 记为"疑似撤单", 常为变盘前兆。 */
function scanCancels(mid, now) {
  for (const [k, r] of _seen) {
    const gone = now - r.last;
    if (gone < 2000 || gone > 240000) continue;
    if (r.last - r.first < CANCEL_MIN_LIFE) continue;
    if (Math.abs(mid - r.price) > mid * 0.08) { _seen.delete(k); continue; }  // 价格跑远致墙出窗 ≠ 撤单
    const touched = r.side === "bid" ? mid <= r.price * 1.0012 : mid >= r.price * 0.9988;
    if (touched) { _seen.delete(k); continue; }            // 被价格吃掉 → 非撤单
    if (_cancels.some((c) => c.key === k)) continue;
    _cancels.push({ key: k, side: r.side, price: r.price, notional: r.notional, life: r.last - r.first, at: r.last });
    _seen.delete(k);
  }
  while (_cancels.length && now - _cancels[0].at > CANCEL_SHOW_MS) _cancels.shift();
  if (_cancels.length > 3) _cancels.splice(0, _cancels.length - 3);
  return _cancels.map((c) => ({ side: c.side, price: c.price, notionalStr: fmtNotional(c.notional), lifeStr: fmtDur(c.life), agoMin: Math.max(1, Math.round((now - c.at) / 60000)) }));
}
export function _resetTracker() { _seen.clear(); _cancels.length = 0; }   // 测试用

export function fmtDur(ms) {
  if (ms < 90 * 1000) return "刚出现";
  if (ms < 3600 * 1000) return `${Math.round(ms / 60000)}分`;
  if (ms < 24 * 3600 * 1000) return `${(ms / 3600000).toFixed(1)}时`;
  return `${(ms / 86400000).toFixed(1)}天`;
}
const fmtNotional = (n) => (n >= 1e8 ? `$${(n / 1e8).toFixed(2)}亿` : `$${Math.round(n / 1e4)}万`);

function detectWalls(levels, side, mid, minAbs, dec = 0) {
  const rp = (n) => { const m = 10 ** dec; return Math.round(n * m) / m; };
  // levels: [[price, qty]...]; 名义额 = price×qty; 监测范围 = 现价 ± 8%
  const range = mid * 0.08;
  const rows = levels.map(([p, q]) => ({ p, n: p * q })).filter((r) => isFinite(r.n) && r.n > 0 && Math.abs(r.p - mid) <= range);
  if (rows.length < 10) return { walls: [], total: 0 };
  const total = rows.reduce((s, r) => s + r.n, 0);
  const ns = rows.map((r) => r.n);
  const med = median(ns), mu = avg(ns);
  const sd = Math.sqrt(avg(ns.map((x) => (x - mu) ** 2)));
  const thr = Math.max(med * 6, mu + 2.5 * sd, minAbs);   // 超大额: 显著高于簿内常态
  // 聚簇: 0.05% 网格内相邻大额档合并成"墙"
  const tol = mid * 0.0005;
  const big = rows.filter((r) => r.n >= thr * 0.55).sort((a, b) => a.p - b.p); // 略放宽后聚簇, 簇总额再过阈
  const clusters = [];
  for (const r of big) {
    const c = clusters[clusters.length - 1];
    if (c && r.p - c.pMax <= tol) { c.n += r.n; c.pw += r.p * r.n; c.pMax = r.p; c.cnt++; }
    else clusters.push({ n: r.n, pw: r.p * r.n, pMax: r.p, cnt: 1 });
  }
  const walls = clusters
    .filter((c) => c.n >= thr)
    .map((c) => ({ side, price: rp(c.pw / c.n), notional: c.n, notionalStr: fmtNotional(c.n), levels: c.cnt, sharePct: +((c.n / total) * 100).toFixed(1) }));
  return { walls, total };
}

export function analyzeOrderFlow(book, mid, atr, now = Date.now(), opts = {}) {
  const minAbs = opts.minAbs || 1000000, dec = opts.dec || 0;
  if (!book || !book.bids || !book.asks || book.bids.length < 10 || book.asks.length < 10 || !mid) return null;
  const bidR = detectWalls(book.bids, "bid", mid, minAbs, dec);
  const askR = detectWalls(book.asks, "ask", mid, minAbs, dec);

  /* 近端失衡 (±0.5%) — 趋势偏向的核心读数 */
  const band = mid * 0.005;
  const nearBid = book.bids.filter(([p]) => p >= mid - band).reduce((s, [p, q]) => s + p * q, 0);
  const nearAsk = book.asks.filter(([p]) => p <= mid + band).reduce((s, [p, q]) => s + p * q, 0);
  const nearTot = nearBid + nearAsk;
  const bidSharePct = nearTot > 0 ? +((nearBid / nearTot) * 100).toFixed(1) : 50;
  const score = clamp(((bidSharePct - 50) / 50) * 12, -6, 6);   // 满偏移(75/25)即满分
  const bias = bidSharePct >= 57 ? "买盘偏强" : bidSharePct <= 43 ? "卖盘偏强" : "均衡";

  const dist = (p) => +(((p - mid) / mid) * 100).toFixed(2);
  const maxN = Math.max(1, ...bidR.walls.map((w) => w.notional), ...askR.walls.map((w) => w.notional));
  const deco = (w) => ({ ...w, distPct: dist(w.price), strength: Math.round((w.notional / maxN) * 100), label: w.side === "bid" ? "买墙·支撑" : "卖墙·压力" });
  let below = bidR.walls.filter((w) => w.price < mid).map(deco).sort((a, b) => (mid - a.price) - (mid - b.price)).slice(0, 3);
  let above = askR.walls.filter((w) => w.price > mid).map(deco).sort((a, b) => (a.price - mid) - (b.price - mid)).slice(0, 3);
  trackWalls([...below, ...above], now);
  below.forEach((w) => { w.since = fmtDur(w.sinceMs || 0); });
  above.forEach((w) => { w.since = fmtDur(w.sinceMs || 0); });
  const cancels = scanCancels(mid, now);
  const strongest = [...below, ...above].sort((a, b) => b.notional - a.notional)[0] || null;

  return {
    above, below, strongest, cancels,
    rangePts: Math.round(mid * 0.08),
    bidSharePct, askSharePct: +(100 - bidSharePct).toFixed(1),
    nearBidStr: fmtNotional(nearBid), nearAskStr: fmtNotional(nearAsk),
    bias, score: +score.toFixed(1),
  };
}
