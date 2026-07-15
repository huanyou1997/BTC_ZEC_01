/* =====================================================================
   smc.js — Smart Money Concepts 引擎 (纯函数, 确定性)
   市场结构 (BOS/CHoCH) · 溢价折价 · 订单块OB · 公允价值缺口FVG ·
   流动性(等高等低/扫荡) · SMC 偏向与评分。
   ===================================================================== */
const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));

// 分形摆动高低点 (左右各 k 根更极端)
function fractals(h, l, k = 2) {
  const sh = [], sl = [];
  for (let i = k; i < h.length - k; i++) {
    let isH = true, isL = true;
    for (let j = i - k; j <= i + k; j++) {
      if (j === i) continue;
      if (h[j] >= h[i]) isH = false;
      if (l[j] <= l[i]) isL = false;
    }
    if (isH) sh.push({ i, price: h[i] });
    if (isL) sl.push({ i, price: l[i] });
  }
  return { sh, sl };
}

export function analyzeSMC(candles, mid, atr) {
  const o = candles.map((c) => c.o), h = candles.map((c) => c.h),
    l = candles.map((c) => c.l), c = candles.map((x) => x.c);
  const N = c.length;
  const price = mid || c[N - 1];
  const r2 = (n) => Math.round(n);
  const { sh, sl } = fractals(h, l, 2);

  /* ---- 市场结构 HH/HL vs LH/LL ---- */
  let structure = "震荡 / 盘整", structDir = 0;
  if (sh.length >= 2 && sl.length >= 2) {
    const hh = sh[sh.length - 1].price > sh[sh.length - 2].price;
    const hl = sl[sl.length - 1].price > sl[sl.length - 2].price;
    const lh = sh[sh.length - 1].price < sh[sh.length - 2].price;
    const ll = sl[sl.length - 1].price < sl[sl.length - 2].price;
    if (hh && hl) { structure = "上升结构 (HH·HL)"; structDir = 1; }
    else if (lh && ll) { structure = "下降结构 (LH·LL)"; structDir = -1; }
  }
  /* ---- 最近结构性突破 BOS / CHoCH ---- */
  let event = { type: "—", dir: "", level: null };
  const lastSH = sh.length ? sh[sh.length - 1] : null;
  const lastSL = sl.length ? sl[sl.length - 1] : null;
  const lc = c[N - 1];
  if (lastSH && lc > lastSH.price) event = { type: structDir < 0 ? "CHoCH" : "BOS", dir: "bull", level: r2(lastSH.price) };
  else if (lastSL && lc < lastSL.price) event = { type: structDir > 0 ? "CHoCH" : "BOS", dir: "bear", level: r2(lastSL.price) };

  /* ---- 交易区间 / 溢价折价 ---- */
  const win = Math.min(60, N);
  const rangeHigh = Math.max(...h.slice(-win)), rangeLow = Math.min(...l.slice(-win));
  const span = rangeHigh - rangeLow || 1;
  const zonePct = clamp((price - rangeLow) / span, 0, 1);
  const zone = zonePct > 0.62 ? "溢价区" : zonePct < 0.38 ? "折价区" : "均衡区";

  /* ---- 订单块 OB (强势位移前的反向K线) ---- */
  const body = (i) => Math.abs(c[i] - o[i]);
  const strong = Math.max(atr * 1.1, span * 0.04);
  let demandOB = null, supplyOB = null;
  for (let i = N - 2; i >= Math.max(1, N - 40); i--) {
    if (demandOB && supplyOB) break;
    if (!demandOB && c[i] > o[i] && body(i) > strong && c[i - 1] < o[i - 1]) {
      const lo = Math.min(l[i - 1], o[i - 1]), hi = Math.max(h[i - 1], c[i - 1]);
      if (hi < price) demandOB = [r2(lo), r2(hi)];
    }
    if (!supplyOB && c[i] < o[i] && body(i) > strong && c[i - 1] > o[i - 1]) {
      const lo = Math.min(l[i - 1], c[i - 1]), hi = Math.max(h[i - 1], o[i - 1]);
      if (lo > price) supplyOB = [r2(lo), r2(hi)];
    }
  }

  /* ---- 公允价值缺口 FVG (3根错位) ---- */
  let bullFVG = null, bearFVG = null;
  for (let i = N - 2; i >= Math.max(1, N - 40); i--) {
    if (bullFVG && bearFVG) break;
    if (i + 1 >= N) continue;
    if (!bullFVG && h[i - 1] < l[i + 1]) { const lo = h[i - 1], hi = l[i + 1]; if (hi <= price) bullFVG = [r2(lo), r2(hi)]; }
    if (!bearFVG && l[i - 1] > h[i + 1]) { const lo = h[i + 1], hi = l[i - 1]; if (lo >= price) bearFVG = [r2(lo), r2(hi)]; }
  }

  /* ---- 流动性: 等高(BSL)/等低(SSL) + 扫荡 ---- */
  const tol = price * 0.0012;
  const eqHighs = [], eqLows = [];
  for (let a = 0; a < sh.length; a++) for (let b = a + 1; b < sh.length; b++) if (Math.abs(sh[a].price - sh[b].price) <= tol) eqHighs.push((sh[a].price + sh[b].price) / 2);
  for (let a = 0; a < sl.length; a++) for (let b = a + 1; b < sl.length; b++) if (Math.abs(sl[a].price - sl[b].price) <= tol) eqLows.push((sl[a].price + sl[b].price) / 2);
  const bsl = eqHighs.filter((p) => p > price).sort((x, y) => x - y)[0] || (lastSH && lastSH.price > price ? lastSH.price : null);
  const ssl = eqLows.filter((p) => p < price).sort((x, y) => y - x)[0] || (lastSL && lastSL.price < price ? lastSL.price : null);

  let sweep = "无";
  for (let i = N - 1; i >= Math.max(1, N - 3); i--) {
    const pHigh = Math.max(...h.slice(Math.max(0, i - 10), i));
    const pLow = Math.min(...l.slice(Math.max(0, i - 10), i));
    if (h[i] > pHigh && c[i] < pHigh) { sweep = "看跌扫荡"; break; }
    if (l[i] < pLow && c[i] > pLow) { sweep = "看涨扫荡"; break; }
  }

  /* ---- SMC 偏向 + 评分 (并入主信号) ---- */
  let s = 0;
  s += structDir * 5;
  if (event.type === "BOS") s += event.dir === "bull" ? 4 : -4;
  if (event.type === "CHoCH") s += event.dir === "bull" ? 6 : -6;   // 转向权重更高
  s += zone === "折价区" ? 5 : zone === "溢价区" ? -5 : 0;
  if (sweep === "看涨扫荡") s += 5;
  if (sweep === "看跌扫荡") s -= 5;
  const score = clamp(s, -15, 15);
  const bias = score >= 5 ? "看多" : score <= -5 ? "看空" : "中性";

  return {
    structure, event, zone, zonePct: +(zonePct * 100).toFixed(0),
    demandOB, supplyOB, bullFVG, bearFVG,
    bsl: bsl ? r2(bsl) : null, ssl: ssl ? r2(ssl) : null, sweep,
    bias, score,
  };
}
