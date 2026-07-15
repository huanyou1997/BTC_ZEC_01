/* ============================================================
   自然交易 · 波段与量能分析 (三维一体的"量能"维度)
   零传统指标: 仅用 OHLCV 与 ATR 尺度, 全部确定性可测
   ============================================================ */

/* zigzag 波段切分: 反向回撤 ≥ k×ATR 确认转折; 末段为进行中波(done=false) */
export function segmentWaves(candles, atrV, k = 1.15) {
  if (!candles || candles.length < 6 || !(atrV > 0)) return [];
  const thr = Math.max(atrV * k, candles[candles.length - 1].c * 0.0008);
  const pts = [];
  let dir = 0, hiP = candles[0].h, hiI = 0, loP = candles[0].l, loI = 0;
  for (let i = 1; i < candles.length; i++) {
    const c = candles[i];
    if (dir >= 0) {
      if (c.h >= hiP) { hiP = c.h; hiI = i; }
      if (dir === 0 && c.l <= loP) { loP = c.l; loI = i; }
      if (hiP - c.l >= thr) {
        if (dir === 0 && hiI > loI) pts.push({ i: loI, p: loP, dir: -1 });
        pts.push({ i: hiI, p: hiP, dir: 1 });
        dir = -1; loP = c.l; loI = i;
      } else if (dir === 0 && c.h - loP >= thr) {
        pts.push({ i: loI, p: loP, dir: -1 });
        dir = 1; hiP = c.h; hiI = i;
      }
    }
    if (dir < 0) {
      if (c.l <= loP) { loP = c.l; loI = i; }
      if (c.h - loP >= thr) {
        pts.push({ i: loI, p: loP, dir: -1 });
        dir = 1; hiP = c.h; hiI = i;
      }
    }
  }
  if (!pts.length) return [];
  /* 转折点 → 波段 */
  const waves = [];
  const sumV = (a, b) => { let s = 0; for (let j = a; j <= b; j++) s += candles[j].v || 0; return s; };
  for (let w = 0; w < pts.length - 1; w++) {
    const A = pts[w], B = pts[w + 1];
    waves.push({ dir: B.p >= A.p ? 1 : -1, i0: A.i, i1: B.i, p0: A.p, p1: B.p, len: Math.abs(B.p - A.p), vol: Math.round(sumV(A.i + 1, B.i) * 10) / 10, bars: B.i - A.i, done: true });
  }
  const L = pts[pts.length - 1], endI = candles.length - 1;
  if (endI > L.i) {
    const lastP = dir >= 0 ? hiP : loP, lastI = dir >= 0 ? hiI : loI;
    waves.push({ dir: dir >= 0 ? 1 : -1, i0: L.i, i1: Math.max(lastI, L.i + 1), p0: L.p, p1: lastP, len: Math.abs(lastP - L.p), vol: Math.round(sumV(L.i + 1, endI) * 10) / 10, bars: endI - L.i, done: false });
  }
  return normalizeWaves(waves);
}

/* 修正退化: 单根大K同时打出双向极值时可能产生 0 根波, 合并同向相邻波 */
function normalizeWaves(waves) {
  const w1 = waves.filter((w) => w.bars > 0 && w.len > 0);
  const out = [];
  for (const w of w1) {
    const p = out[out.length - 1];
    if (p && p.dir === w.dir) { p.i1 = w.i1; p.p1 = w.p1; p.len = Math.abs(p.p1 - p.p0); p.vol = Math.round((p.vol + w.vol) * 10) / 10; p.bars += w.bars; p.done = w.done; }
    else out.push({ ...w });
  }
  return out;
}

/* 同向已完成波的量能连续递减链长 (≥2 才是趋势性衰竭) */
export function volumeDecay(waves, dir) {
  const arr = waves.filter((w) => w.dir === dir && w.done).map((w) => w.vol);
  if (arr.length < 2) return { chain: arr.length, waves: arr.length };
  let chain = 1;
  for (let i = arr.length - 1; i > 0 && arr[i] < arr[i - 1]; i--) chain++;
  return { chain, waves: arr.length };
}

/* 量价背离: 最近同向完成波创出新极值, 但量能较前一波变化 pct%; pct≤-threshold 为确认 */
export function volumeDivergence(waves, side, threshold = 30) {
  const dir = side === "short" ? 1 : -1;
  const arr = waves.filter((w) => w.dir === dir && w.done);
  if (arr.length < 2) return { ok: false, reason: "波段样本不足" };
  const prev = arr[arr.length - 2], last = arr[arr.length - 1];
  const newExtreme = dir === 1 ? last.p1 > prev.p1 : last.p1 < prev.p1;
  if (!newExtreme) return { ok: false, reason: side === "short" ? "未创新高波段" : "未创新低波段" };
  if (!(prev.vol > 0)) return { ok: false, reason: "前波量能缺失" };
  const pct = Math.round((last.vol / prev.vol - 1) * 100);
  return { ok: pct <= -threshold, pct, newExtreme: true, type: side === "short" ? "顶背离" : "底背离" };
}

/* K线过程: 上/下影线相对实体的倍数 (实体过小时以 6% 振幅为下限, 防除零) */
export function wickOf(c) {
  if (!c) return { upperX: 0, lowerX: 0 };
  const range = c.h - c.l, body = Math.abs(c.c - c.o);
  const eff = Math.max(body, range * 0.06, 1e-9);
  return { upperX: Math.round(((c.h - Math.max(c.o, c.c)) / eff) * 10) / 10, lowerX: Math.round(((Math.min(c.o, c.c) - c.l) / eff) * 10) / 10 };
}

/* K线组合: 已收盘K的连续阴/阳根数 */
export function candleStreak(candles) {
  let bear = 0, bull = 0;
  for (let i = candles.length - 1; i >= 0; i--) { const k = candles[i]; if (k.c < k.o) bear++; else break; }
  if (!bear) for (let i = candles.length - 1; i >= 0; i--) { const k = candles[i]; if (k.c > k.o) bull++; else break; }
  return { bear, bull };
}

/* 汇总入口: candles 含成形中末根 → 内部剔除后分析 */
export function analyzeNature(candles, atrV) {
  if (!candles || candles.length < 26) return null;
  const closed = candles.slice(0, -1);
  const waves = segmentWaves(closed, atrV);
  if (!waves.length) return null;
  return {
    waves: waves.slice(-8),
    upDecay: volumeDecay(waves, 1),
    downDecay: volumeDecay(waves, -1),
    divTop: volumeDivergence(waves, "short"),
    divBot: volumeDivergence(waves, "long"),
    wick: wickOf(closed[closed.length - 1]),
    streak: candleStreak(closed),
  };
}
