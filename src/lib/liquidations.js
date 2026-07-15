/* =====================================================================
   liquidations.js — 清算热区 (Liquidation Levels) 估算引擎 (纯函数)
   v2 优化:
   · 多/空清算池分侧聚类 (标签不再混淆);
   · 过滤"已被消耗"的池 (多头清算池只在价下方有效, 空头清算池只在价上方
     有效 — 价格已穿过的池视为已清算, 剔除, 修复价下方出现"空头清算"的问题);
   · 新增磁吸偏向 magnet: 上方(空头清算=轧空燃料) vs 下方(多头清算=多杀多)
     的权重占比, 作为价格被"吸"往哪侧的趋势参考。
   估算口径: 放量+方向K线=大额新仓, 按 100x/50x/25x 推算强平价, 量×时效加权。
   ===================================================================== */
const avg = (a) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : 0);
const stddev = (a, m) => { const u = m != null ? m : avg(a); return Math.sqrt(avg(a.map((x) => (x - u) ** 2))); };

const TIERS = [
  { lev: 100, dist: 0.01, w: 1.00 },
  { lev: 50, dist: 0.02, w: 0.66 },
  { lev: 25, dist: 0.04, w: 0.40 },
];

function cluster(raw, tol) {
  raw.sort((a, b) => a.price - b.price);
  const out = [];
  for (const r of raw) {
    const c = out[out.length - 1];
    if (c && r.price - c.pMax <= tol) { c.pw += r.price * r.weight; c.wsum += r.weight; c.pMax = r.price; c.n++; }
    else out.push({ pw: r.price * r.weight, wsum: r.weight, pMax: r.price, n: 1 });
  }
  return out.map((c) => ({ price: c.pw / c.wsum, weight: c.wsum, n: c.n }));
}

export function analyzeLiquidations(candles, price, atr, oi, dec = 0) {
  const _rp = (n) => { const m = 10 ** dec; return Math.round(n * m) / m; };
  const N = candles.length;
  if (N < 24) return null;
  const vols = candles.map((c) => c.v || 0);
  const base = Math.min(N, 60);
  const avgVol = avg(vols.slice(-base));
  const sdVol = stddev(vols.slice(-base), avgVol) || 1;

  const lookback = Math.min(N, 120);
  const rawLong = [], rawShort = [];
  for (let i = N - lookback; i < N - 1; i++) {
    const c = candles[i];
    const vol = c.v || 0;
    if (vol <= 0) continue;
    const volZ = (vol - avgVol) / sdVol;
    if (volZ < 0.8) continue;                          // 仅放量K线 = 大额新仓
    const range = (c.h - c.l) || 1;
    const bodyRatio = (c.c - c.o) / range;
    if (Math.abs(bodyRatio) < 0.28) continue;          // 需方向共识
    const anchor = (c.h + c.l + c.c) / 3;
    const recency = (i - (N - lookback)) / lookback;
    const recencyW = 0.45 + 0.55 * recency;
    const inflowW = Math.min(3.2, volZ);
    const weightBase = inflowW * recencyW * Math.min(1, Math.abs(bodyRatio) * 1.4);
    const side = bodyRatio > 0 ? rawLong : rawShort;
    for (const t of TIERS) {
      const lp = bodyRatio > 0 ? anchor * (1 - t.dist) : anchor * (1 + t.dist);
      side.push({ price: lp, weight: weightBase * t.w });
    }
  }
  if (!rawLong.length && !rawShort.length) return null;

  const tol = Math.max(price * 0.0022, atr * 0.28);
  // 分侧聚类 + 过滤已消耗池: 多头清算只保留价下方, 空头清算只保留价上方
  const longPools = cluster(rawLong, tol).filter((p) => p.price < price).map((p) => ({ ...p, side: "longLiq" }));
  const shortPools = cluster(rawShort, tol).filter((p) => p.price > price).map((p) => ({ ...p, side: "shortLiq" }));
  let cl = [...longPools, ...shortPools];
  if (!cl.length) return null;
  const maxW = Math.max(...cl.map((c) => c.weight)) || 1;
  cl.forEach((c) => { c.strength = Math.round((c.weight / maxW) * 100); });
  cl = cl.filter((c) => c.strength >= 22);
  if (!cl.length) return null;

  const tag = (c) => ({
    price: _rp(c.price), side: c.side, strength: c.strength,
    distPct: +(((c.price - price) / price) * 100).toFixed(2),
    label: c.side === "longLiq" ? "多头清算" : "空头清算",
  });
  const below = cl.filter((c) => c.side === "longLiq").sort((a, b) => (price - a.price) - (price - b.price));
  const above = cl.filter((c) => c.side === "shortLiq").sort((a, b) => (a.price - price) - (b.price - price));
  const strongest = [...cl].sort((a, b) => b.weight - a.weight)[0] || null;

  // 磁吸偏向: 上方空头清算(轧空燃料) vs 下方多头清算(多杀多燃料) 权重占比
  const upW = above.reduce((s, c) => s + c.weight, 0);
  const downW = below.reduce((s, c) => s + c.weight, 0);
  const totW = upW + downW;
  const magnet = totW > 0 ? {
    upPct: Math.round((upW / totW) * 100), downPct: Math.round((downW / totW) * 100),
    dir: upW > downW * 1.25 ? "偏上(轧空燃料多)" : downW > upW * 1.25 ? "偏下(多杀多燃料多)" : "均衡",
  } : null;

  const lastClosed = candles[N - 2];
  let inflow = null;
  if (lastClosed) {
    const vZ = ((lastClosed.v || 0) - avgVol) / sdVol;
    const br = (lastClosed.c - lastClosed.o) / ((lastClosed.h - lastClosed.l) || 1);
    if (vZ >= 1.0 && Math.abs(br) >= 0.3) inflow = { side: br > 0 ? "多头涌入" : "空头涌入", volZ: +vZ.toFixed(1) };
  }

  return {
    above: above.slice(0, 3).map(tag), below: below.slice(0, 3).map(tag),
    strongest: strongest ? tag(strongest) : null,
    nearestAbove: above[0] ? tag(above[0]) : null,
    nearestBelow: below[0] ? tag(below[0]) : null,
    inflow, oi: oi || null, count: cl.length, magnet,
  };
}
