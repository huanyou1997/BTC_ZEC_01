/* =====================================================================
   srlevels.js — 支撑/压力 v2 (高精度, 纯函数)
   三源候选共振:
   ① 分形枢轴 (左右各2根更极端, 近期加权);
   ② 成交量分布 HVN (把每根K线的量摊到其区间覆盖的价格桶, 局部峰值
      = 高成交密集区, 是天然的吸附/反转位);
   ③ 超大挂单墙 (orderflow 引擎输出, 实时盘口的真金白银)。
   精度机制:
   · ATR 自适应聚类 (拆散的候选并成一个位);
   · 触碰验证: 统计价格"打到该位又被推回"的次数 (支撑=下影触及后收上方,
     压力=上影触及后收下方), 多次验证过的位才是真位;
   · 强度评分 0-100 = 触碰×16 + HVN共振16 + 巨墙共振18 + 枢轴密度 + 近期性;
   · 距现价 <0.35×ATR 的噪声位剔除; 优先强位(≥22), 不足再按距离补齐;
   · 输出严格 最近在前: 压力升序 R1<R2<R3, 支撑降序 S1>S2>S3。
   ===================================================================== */
const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));
const median = (a) => { if (!a.length) return 0; const b = [...a].sort((x, y) => x - y); const m = b.length >> 1; return b.length % 2 ? b[m] : (b[m - 1] + b[m]) / 2; };

function fractalPivots(h, l, k = 2) {
  const ph = [], pl = [];
  for (let i = k; i < h.length - k; i++) {
    let isH = true, isL = true;
    for (let j = i - k; j <= i + k; j++) {
      if (j === i) continue;
      if (h[j] >= h[i]) isH = false;
      if (l[j] <= l[i]) isL = false;
    }
    if (isH) ph.push({ i, price: h[i] });
    if (isL) pl.push({ i, price: l[i] });
  }
  return { ph, pl };
}

function volumeProfile(candles, mid, atr) {
  const bucket = Math.max(atr * 0.2, mid * 0.0006);
  const vol = new Map();
  for (const c of candles) {
    const lo = Math.min(c.l, c.h), hi = Math.max(c.l, c.h);
    const b0 = Math.floor(lo / bucket), b1 = Math.floor(hi / bucket);
    const span = Math.max(1, b1 - b0 + 1);
    const per = (c.v || 0) / span;
    for (let b = b0; b <= b1; b++) vol.set(b, (vol.get(b) || 0) + per);
  }
  const entries = [...vol.entries()].sort((a, b) => a[0] - b[0]);
  const vals = entries.map((e) => e[1]).filter((v) => v > 0);
  const med = median(vals);
  const hvns = [];
  for (let i = 0; i < entries.length; i++) {
    const [b, v] = entries[i];
    if (v < med * 1.5) continue;
    let isPeak = true;
    for (let j = Math.max(0, i - 2); j <= Math.min(entries.length - 1, i + 2); j++) {
      if (j !== i && entries[j][1] > v) { isPeak = false; break; }
    }
    if (isPeak) hvns.push({ price: (b + 0.5) * bucket, v });
  }
  return hvns.sort((a, b) => b.v - a.v).slice(0, 12);
}

export function computeSR(candles, mid, atr, walls = [], dec = 0) {
  const rp = (n) => { const m = 10 ** dec; return Math.round(n * m) / m; };
  const N = candles.length;
  if (N < 20 || !mid) {
    return { support: [], resistance: [] };
  }
  const h = candles.map((c) => c.h), l = candles.map((c) => c.l), c = candles.map((x) => x.c);
  const tolC = Math.max(atr * 0.35, mid * 0.0012);       // 聚类容差
  const tolT = Math.max(atr * 0.22, mid * 0.0008);       // 触碰容差
  const minDist = atr * 0.35;                             // 距现价噪声带

  /* --- 候选 --- */
  const cands = [];
  const { ph, pl } = fractalPivots(h, l, 2);
  for (const p of ph) cands.push({ price: p.price, w: 1 + 0.8 * (p.i / N), pivot: 1 });
  for (const p of pl) cands.push({ price: p.price, w: 1 + 0.8 * (p.i / N), pivot: 1 });
  for (const v of volumeProfile(candles, mid, atr)) cands.push({ price: v.price, w: 1.5, hvn: 1 });
  for (const w of walls) if (w && isFinite(w.price)) cands.push({ price: w.price, w: 1.6 + clamp((w.notional || 0) / 1e7, 0, 1) * 0.8, wall: 1, wallStr: w.notionalStr });
  if (!cands.length) return { support: [], resistance: [] };

  /* --- 聚类 --- */
  cands.sort((a, b) => a.price - b.price);
  const clusters = [];
  for (const x of cands) {
    const g = clusters[clusters.length - 1];
    if (g && x.price - g.pMax <= tolC) {
      g.pw += x.price * x.w; g.wsum += x.w; g.pMax = x.price;
      g.pivot += x.pivot || 0; g.hvn = g.hvn || !!x.hvn; g.wall = g.wall || !!x.wall;
      if (x.wallStr) g.wallStr = x.wallStr;
    } else {
      clusters.push({ pw: x.price * x.w, wsum: x.w, pMax: x.price, pivot: x.pivot || 0, hvn: !!x.hvn, wall: !!x.wall, wallStr: x.wallStr });
    }
  }

  /* --- 触碰验证 + 强度 --- */
  const levels = clusters.map((g) => {
    const price = g.pw / g.wsum;
    let supT = 0, resT = 0, lastTouch = 0;
    for (let i = 0; i < N; i++) {
      if (Math.abs(l[i] - price) <= tolT && c[i] > price) { supT++; lastTouch = i; }
      if (Math.abs(h[i] - price) <= tolT && c[i] < price) { resT++; lastTouch = i; }
    }
    const recency = lastTouch / N;
    const mk = (sideT, flipT) => Math.round(clamp(
      Math.min(60, sideT * 16 + flipT * 6) + (g.hvn ? 16 : 0) + (g.wall ? 18 : 0) + Math.min(12, g.pivot * 4) + recency * 8,
      5, 100));
    return {
      price: rp(price), hvn: g.hvn, wall: g.wall, wallStr: g.wallStr || null,
      supTouch: supT, resTouch: resT,
      strengthAsSup: mk(supT, resT), strengthAsRes: mk(resT, supT),
    };
  });

  /* --- 分侧, 最近在前, 优先强位 --- */
  const pickSide = (arr, isSup) => {
    const side = arr
      .filter((x) => (isSup ? x.price <= mid - minDist : x.price >= mid + minDist))
      .map((x) => ({ price: x.price, strength: isSup ? x.strengthAsSup : x.strengthAsRes, touches: isSup ? x.supTouch : x.resTouch, hvn: x.hvn, wall: x.wall, wallStr: x.wallStr }))
      .sort((a, b) => (isSup ? b.price - a.price : a.price - b.price));   // 最近在前
    const strong = side.filter((x) => x.strength >= 22);
    const out = strong.slice(0, 3);
    for (const x of side) { if (out.length >= 3) break; if (!out.includes(x)) out.push(x); }
    out.sort((a, b) => (isSup ? b.price - a.price : a.price - b.price));
    return out;
  };
  let resistance = pickSide(levels, false);
  let support = pickSide(levels, true);

  /* --- 兜底补齐 (稀疏数据): ATR 外推, 保证引擎拿到 3 档 --- */
  const recentHigh = Math.max(...h.slice(-30)), recentLow = Math.min(...l.slice(-30));
  while (resistance.length < 3) {
    const base = resistance.length ? resistance[resistance.length - 1].price : Math.max(recentHigh, mid + minDist);
    resistance.push({ price: rp(base + atr), strength: 10, touches: 0, hvn: false, wall: false, wallStr: null });
  }
  while (support.length < 3) {
    const base = support.length ? support[support.length - 1].price : Math.min(recentLow, mid - minDist);
    support.push({ price: rp(base - atr), strength: 10, touches: 0, hvn: false, wall: false, wallStr: null });
  }
  return { support, resistance };
}
