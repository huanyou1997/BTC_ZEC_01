/* =====================================================================
   indicators.js — 纯规则量化引擎 (无任何依赖)
   输入: 规范化后的 {ticker, candles, book} (数值)
   输出: UI 直接消费的 data 对象
   所有信号由确定性规则计算, 同样输入必得同样输出。
   ===================================================================== */

/* ---------- 基础数学 ---------- */
const sum = (a) => a.reduce((s, x) => s + x, 0);
const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));
const last = (a) => a[a.length - 1];
const avg = (a) => (a.length ? sum(a) / a.length : 0);

import { analyzeSMC } from "./smc.js";
import { analyzeLiquidations } from "./liquidations.js";
import { analyzeOrderFlow } from "./orderflow.js";
import { computeSR } from "./srlevels.js";
import { analyzeNature } from "./waves.js";
import { COINS } from "./coins.js";

function sma(values, period) {
  if (values.length < period) return null;
  return sum(values.slice(-period)) / period;
}

// 完整 EMA 序列 (用 SMA 播种)
function emaSeries(values, period) {
  if (values.length < period) return [];
  const k = 2 / (period + 1);
  const out = [];
  let prev = sum(values.slice(0, period)) / period;
  out[period - 1] = prev;
  for (let i = period; i < values.length; i++) {
    prev = values[i] * k + prev * (1 - k);
    out[i] = prev;
  }
  return out;
}
const ema = (values, period) => last(emaSeries(values, period)) ?? null;

// Wilder RSI, 返回整段序列 (与 closes 对齐, 前 period 个为 null)
function rsiSeries(closes, period = 14) {
  const out = new Array(closes.length).fill(null);
  if (closes.length < period + 1) return out;
  let gain = 0, loss = 0;
  for (let i = 1; i <= period; i++) {
    const d = closes[i] - closes[i - 1];
    if (d >= 0) gain += d; else loss -= d;
  }
  let avgG = gain / period, avgL = loss / period;
  out[period] = avgL === 0 ? 100 : 100 - 100 / (1 + avgG / avgL);
  for (let i = period + 1; i < closes.length; i++) {
    const d = closes[i] - closes[i - 1];
    const g = d > 0 ? d : 0, l = d < 0 ? -d : 0;
    avgG = (avgG * (period - 1) + g) / period;
    avgL = (avgL * (period - 1) + l) / period;
    out[i] = avgL === 0 ? 100 : 100 - 100 / (1 + avgG / avgL);
  }
  return out;
}

// Wilder ATR
function atr(highs, lows, closes, period = 14) {
  const n = closes.length;
  if (n < period + 1) return null;
  const tr = [];
  for (let i = 1; i < n; i++) {
    tr.push(Math.max(
      highs[i] - lows[i],
      Math.abs(highs[i] - closes[i - 1]),
      Math.abs(lows[i] - closes[i - 1])
    ));
  }
  let a = sum(tr.slice(0, period)) / period;
  for (let i = period; i < tr.length; i++) a = (a * (period - 1) + tr[i]) / period;
  return a;
}

// 线性回归斜率 (每根K线的价格变化), 用最小二乘
function linregSlope(values) {
  const n = values.length;
  if (n < 2) return 0;
  const xs = [...Array(n).keys()];
  const mx = sum(xs) / n, my = sum(values) / n;
  let num = 0, den = 0;
  for (let i = 0; i < n; i++) { num += (xs[i] - mx) * (values[i] - my); den += (xs[i] - mx) ** 2; }
  return den === 0 ? 0 : num / den;
}

// Kaufman 效率比: 净位移 / 总路程  → 1=强趋势, 0=纯震荡
function efficiencyRatio(closes, period) {
  if (closes.length < period + 1) return 0;
  const seg = closes.slice(-(period + 1));
  const net = Math.abs(last(seg) - seg[0]);
  let path = 0;
  for (let i = 1; i < seg.length; i++) path += Math.abs(seg[i] - seg[i - 1]);
  return path === 0 ? 0 : net / path;
}

// 摆动高低点 (枢轴), 左右各 k 根更极端
function pivots(highs, lows, k = 2) {
  const ph = [], pl = [];
  for (let i = k; i < highs.length - k; i++) {
    let isH = true, isL = true;
    for (let j = i - k; j <= i + k; j++) {
      if (j === i) continue;
      if (highs[j] >= highs[i]) isH = false;
      if (lows[j] <= lows[i]) isL = false;
    }
    if (isH) ph.push({ i, price: highs[i] });
    if (isL) pl.push({ i, price: lows[i] });
  }
  return { ph, pl };
}

// 把相近价位聚成支撑/阻力簇 (按触碰次数与新近度计强度)
/* ---------- 紧凑格式化 ---------- */
function compact(n) {
  if (!isFinite(n)) return "—";
  const a = Math.abs(n);
  if (a >= 1e9) return (n / 1e9).toFixed(2) + "B";
  if (a >= 1e6) return (n / 1e6).toFixed(1) + "M";
  if (a >= 1e3) return (n / 1e3).toFixed(0) + "K";
  return n.toFixed(0);
}
let _dec = 0;
const r0 = (n) => { const m = 10 ** _dec; return Math.round(n * m) / m; };

/* ---------- RSI 分区 / 背离 ---------- */
function rsiZoneLabel(v) {
  if (v == null) return "—";
  if (v < 30) return "超卖";
  if (v < 45) return "偏弱";
  if (v <= 55) return "中性";
  if (v <= 70) return "偏强";
  return "超买";
}

// 简易背离: 取最近两个枢轴低/高, 比较价格与该处RSI
function detectDivergence(closes, highs, lows, rsiArr) {
  const { ph, pl } = pivots(highs, lows, 2);
  const recent = (arr) => arr.filter((p) => rsiArr[p.i] != null).slice(-2);
  const lows2 = recent(pl), highs2 = recent(ph);
  if (lows2.length === 2) {
    const [a, b] = lows2;
    if (lows[b.i] < lows[a.i] && rsiArr[b.i] > rsiArr[a.i] + 1) return "看涨背离";
  }
  if (highs2.length === 2) {
    const [a, b] = highs2;
    if (highs[b.i] > highs[a.i] && rsiArr[b.i] < rsiArr[a.i] - 1) return "看跌背离";
  }
  return "无";
}

// 供多时间级别背离检测复用 (api.js 对各级别K线调用)
export function divergenceOf(candles) {
  if (!candles || candles.length < 20) return "无";
  const c = candles.map((x) => x.c), h = candles.map((x) => x.h), l = candles.map((x) => x.l);
  const rsiArr = rsiSeries(c, 14);
  const d = detectDivergence(c, h, l, rsiArr);
  return d === "看涨背离" ? "底背离" : d === "看跌背离" ? "顶背离" : "无";
}

// 供多时间级别趋势共振复用 (api.js 对各级别K线调用)
export function trendOf(candles) {
  if (!candles || candles.length < 25) return null;
  const c = candles.map((x) => x.c);
  const e21 = ema(c, 21), e50 = c.length >= 55 ? ema(c, 50) : null;
  const px = c[c.length - 1];
  const slope = linregSlope(c.slice(-14)) / (px || 1);
  if (e50 != null) {
    const sep = (e21 - e50) / (px || 1);
    if (px > e21 && sep > 0.0008 && slope > 0.0002) return "多头";
    if (px < e21 && sep < -0.0008 && slope < -0.0002) return "空头";
  } else {
    if (px > e21 && slope > 0.0005) return "多头";
    if (px < e21 && slope < -0.0005) return "空头";
  }
  return "震荡";
}

/* ---------- ADX (Wilder 14): 趋势强度 + 方向 ---------- */
function adxCalc(highs, lows, closes, n = 14) {
  const N = closes.length;
  if (N < n * 2 + 2) return null;
  let trS = 0, pdmS = 0, mdmS = 0;
  const dxArr = [];
  let prevTrS, prevPdmS, prevMdmS;
  for (let i = 1; i < N; i++) {
    const up = highs[i] - highs[i - 1], dn = lows[i - 1] - lows[i];
    const pdm = up > dn && up > 0 ? up : 0;
    const mdm = dn > up && dn > 0 ? dn : 0;
    const tr = Math.max(highs[i] - lows[i], Math.abs(highs[i] - closes[i - 1]), Math.abs(lows[i] - closes[i - 1]));
    if (i <= n) { trS += tr; pdmS += pdm; mdmS += mdm; if (i === n) { prevTrS = trS; prevPdmS = pdmS; prevMdmS = mdmS; } continue; }
    prevTrS = prevTrS - prevTrS / n + tr;
    prevPdmS = prevPdmS - prevPdmS / n + pdm;
    prevMdmS = prevMdmS - prevMdmS / n + mdm;
    const pdi = prevTrS ? (prevPdmS / prevTrS) * 100 : 0;
    const mdi = prevTrS ? (prevMdmS / prevTrS) * 100 : 0;
    const dx = pdi + mdi ? (Math.abs(pdi - mdi) / (pdi + mdi)) * 100 : 0;
    dxArr.push({ dx, pdi, mdi });
  }
  if (dxArr.length < n) return null;
  let adx = dxArr.slice(0, n).reduce((s2, x) => s2 + x.dx, 0) / n;
  for (let i = n; i < dxArr.length; i++) adx = (adx * (n - 1) + dxArr[i].dx) / n;
  const lastD = dxArr[dxArr.length - 1];
  return { adx, pdi: lastD.pdi, mdi: lastD.mdi };
}

/* =====================================================================
   主分析函数
   ===================================================================== */
/* ---------- MACD / KDJ / 量价 ---------- */
function macdCalc(closes, fast = 12, slow = 26, sig = 9) {
  if (closes.length < slow + sig) return null;
  const ef = emaSeries(closes, fast), es = emaSeries(closes, slow);
  const macdVals = [];
  for (let i = 0; i < closes.length; i++) if (ef[i] != null && es[i] != null) macdVals.push(ef[i] - es[i]);
  if (macdVals.length < sig + 1) return null;
  const sigS = emaSeries(macdVals, sig);
  const macdNow = last(macdVals), signalNow = last(sigS), hist = macdNow - signalNow;
  const pM = macdVals[macdVals.length - 2], pS = sigS[sigS.length - 2];
  return { macd: macdNow, signal: signalNow, hist, prevHist: (pM != null && pS != null) ? pM - pS : hist };
}

function kdjCalc(highs, lows, closes, n = 9) {
  if (closes.length < n + 2) return null;
  let K = 50, D = 50, Kp = 50, Dp = 50;
  for (let i = n - 1; i < closes.length; i++) {
    let hh = -Infinity, ll = Infinity;
    for (let j = i - n + 1; j <= i; j++) { if (highs[j] > hh) hh = highs[j]; if (lows[j] < ll) ll = lows[j]; }
    const rsv = hh === ll ? 50 : ((closes[i] - ll) / (hh - ll)) * 100;
    Kp = K; Dp = D;
    K = (2 * K + rsv) / 3;
    D = (2 * D + K) / 3;
  }
  return { k: K, d: D, j: 3 * K - 2 * D, prevK: Kp, prevD: Dp };
}

function volPriceCalc(closes, vols) {
  const N = closes.length;
  if (N < 4) return null;
  const i = N - 2;                                   // 最后一根已收盘K线 (避免在用未走完的当前K线)
  const priceChg = closes[i] - closes[i - 1];
  const avgVol = avg(vols.slice(Math.max(0, i - 20), i)), volRatio = avgVol ? vols[i] / avgVol : 1;
  const volUp = volRatio > 1.1, volDn = volRatio < 0.9;
  let obv = 0; const obvArr = [0];
  for (let k = 1; k < N; k++) { obv += closes[k] > closes[k - 1] ? vols[k] : closes[k] < closes[k - 1] ? -vols[k] : 0; obvArr.push(obv); }
  const obvSlope = linregSlope(obvArr.slice(-10));
  const up = priceChg >= 0;
  let label, detail, score;
  if (up && volUp) { label = "价涨量增"; detail = "放量上涨, 趋势健康"; score = 8; }
  else if (up && volDn) { label = "价涨量缩"; detail = "缩量上涨, 动能不足/背离"; score = -4; }
  else if (!up && volUp) { label = "价跌量增"; detail = "放量下跌, 抛压沉重"; score = -8; }
  else { label = "价跌量缩"; detail = "缩量下跌, 抛压衰竭/企稳"; score = 4; }
  score += obvSlope > 0 ? 3 : obvSlope < 0 ? -3 : 0;
  return { label, detail, obvBias: obvSlope > 0 ? "OBV 上升" : obvSlope < 0 ? "OBV 下降" : "OBV 走平", volRatio: +volRatio.toFixed(2), score: clamp(score, -12, 12) };
}

/* ---------- BOLL / CCI / Williams%R / TradingView 评级 ---------- */
function stddev(arr, mean) { const m = mean != null ? mean : avg(arr); return Math.sqrt(avg(arr.map((x) => (x - m) ** 2))); }

function bollinger(closes, n = 20, k = 2) {
  if (closes.length < n) return null;
  const slice = closes.slice(-n);
  const basis = avg(slice), dev = stddev(slice, basis);
  const upper = basis + k * dev, lower = basis - k * dev;
  const bandwidth = basis ? (upper - lower) / basis : 0;
  let bwSum = 0, cnt = 0;
  for (let i = Math.max(n, closes.length - 20); i <= closes.length; i++) {
    const sl = closes.slice(i - n, i);
    if (sl.length < n) continue;
    const b = avg(sl), d = stddev(sl, b);
    bwSum += b ? (2 * k * d) / b : 0; cnt++;
  }
  return { basis, upper, lower, bandwidth, bwAvg: cnt ? bwSum / cnt : bandwidth };
}

function cci(highs, lows, closes, n = 20) {
  if (closes.length < n) return null;
  const tp = [];
  for (let i = closes.length - n; i < closes.length; i++) tp.push((highs[i] + lows[i] + closes[i]) / 3);
  const ma = avg(tp), md = avg(tp.map((x) => Math.abs(x - ma)));
  return md ? (last(tp) - ma) / (0.015 * md) : 0;
}

function williamsR(highs, lows, closes, n = 14) {
  if (closes.length < n) return null;
  let hh = -Infinity, ll = Infinity;
  for (let i = closes.length - n; i < closes.length; i++) { if (highs[i] > hh) hh = highs[i]; if (lows[i] < ll) ll = lows[i]; }
  return hh === ll ? -50 : ((hh - last(closes)) / (hh - ll)) * -100;
}

// VWAP (滚动窗口, 含 ±σ 带): 成交量加权典型价 (H+L+C)/3
function vwapCalc(candles, lookback = 20) {
  const n = Math.min(lookback, candles.length);
  if (n < 2) return null;
  const seg = candles.slice(-n);
  let pv = 0, vol = 0; const tps = [];
  for (const c of seg) { const tp = (c.h + c.l + c.c) / 3, v = c.v || 0; tps.push({ tp, v }); pv += tp * v; vol += v; }
  if (vol <= 0) { const m = avg(tps.map((x) => x.tp)); return { vwap: m, sigma: 0, upper1: m, lower1: m, upper2: m, lower2: m }; }
  const vwap = pv / vol;
  let varV = 0; for (const x of tps) varV += x.v * (x.tp - vwap) ** 2;
  const sigma = Math.sqrt(varV / vol);
  return { vwap, sigma, upper1: vwap + sigma, lower1: vwap - sigma, upper2: vwap + 2 * sigma, lower2: vwap - 2 * sigma };
}

// TradingView 风格汇总: 7 振荡指标 + 均线组(含 VWAP) → 投票计数与评级
function tvRating(closes, highs, lows, mid, osc) {
  const N = closes.length, price = mid || last(closes);
  // 均线投票 (价格 vs SMA/EMA 10/20/50/100/200 + VWAP)
  let maBuy = 0, maSell = 0, maNeu = 0;
  const voteMA = (v) => { if (v == null) return; if (price > v) maBuy++; else if (price < v) maSell++; else maNeu++; };
  for (const p of [10, 20, 50, 100, 200]) { voteMA(sma(closes, p)); voteMA(ema(closes, p)); }
  voteMA(osc.vwap);
  const maTotal = maBuy + maSell + maNeu, maScore = maTotal ? (maBuy - maSell) / maTotal : 0;
  // 振荡指标投票
  let oBuy = 0, oSell = 0, oNeu = 0;
  const vote = (v) => { if (v > 0) oBuy++; else if (v < 0) oSell++; else oNeu++; };
  vote(osc.rsi < 30 ? 1 : osc.rsi > 70 ? -1 : 0);                                   // RSI
  vote(osc.k < 20 && osc.k > osc.d ? 1 : osc.k > 80 && osc.k < osc.d ? -1 : 0);     // Stochastic
  vote(osc.macd > osc.signal ? 1 : osc.macd < osc.signal ? -1 : 0);                 // MACD
  const cciV = cci(highs, lows, closes, 20);
  vote(cciV == null ? 0 : cciV < -100 ? 1 : cciV > 100 ? -1 : 0);                   // CCI
  const mom = N > 10 ? closes[N - 1] - closes[N - 1 - 10] : 0;
  vote(mom > 0 ? 1 : mom < 0 ? -1 : 0);                                             // Momentum
  const wr = williamsR(highs, lows, closes, 14);
  vote(wr == null ? 0 : wr < -80 ? 1 : wr > -20 ? -1 : 0);                          // Williams %R
  vote(osc.bollLower != null && price < osc.bollLower ? 1 : osc.bollUpper != null && price > osc.bollUpper ? -1 : 0); // BOLL
  const oTotal = oBuy + oSell + oNeu, oScore = oTotal ? (oBuy - oSell) / oTotal : 0;
  const overall = (maScore + oScore) / 2;
  const category = overall >= 0.5 ? "强烈买入" : overall >= 0.1 ? "买入" : overall > -0.1 ? "中立" : overall > -0.5 ? "卖出" : "强烈卖出";
  return {
    overall: +overall.toFixed(2), category,
    osc: { buy: oBuy, sell: oSell, neutral: oNeu, score: +oScore.toFixed(2) },
    ma: { buy: maBuy, sell: maSell, neutral: maNeu, score: +maScore.toFixed(2) },
  };
}

export function analyze(nd, tf, risk, coin = COINS.BTCUSDT) {
  _dec = coin.dec || 0;
  const { ticker, candles, book } = nd;
  const o = candles.map((c) => c.o);
  const h = candles.map((c) => c.h);
  const l = candles.map((c) => c.l);
  const c = candles.map((c) => c.c);
  const v = candles.map((c) => c.v);
  const N = c.length;

  const bestBid = book.bids[0]?.[0] ?? ticker.bid;
  const bestAsk = book.asks[0]?.[0] ?? ticker.ask;
  const mid = (bestBid + bestAsk) / 2 || ticker.last;

  /* --- 指标 --- */
  const ema21 = ema(c, Math.min(21, N - 1)) ?? last(c);
  const ema50 = ema(c, Math.min(50, N - 1)) ?? sma(c, Math.min(50, N)) ?? last(c);
  const slope = linregSlope(c.slice(-20));
  const slopePct = (slope / mid) * 100; // %/根
  const er = efficiencyRatio(c, 20);
  const rsiArr = rsiSeries(c, 14);
  const rsi = last(rsiArr.filter((x) => x != null)) ?? 50;
  const rsiPrev = rsiArr.filter((x) => x != null).slice(-2)[0] ?? rsi;
  const atrV = atr(h, l, c, 14) ?? (mid * 0.01);
  const atrPct = (atrV / mid) * 100;
  const divergence = detectDivergence(c, h, l, rsiArr);

  /* --- 量能 --- */
  const recentVol = sma(v, Math.min(6, N)) ?? 0;
  const priorVol = v.length >= 12 ? sum(v.slice(-12, -6)) / 6 : recentVol;
  const volRatio = priorVol ? recentVol / priorVol : 1;
  const volTrend = volRatio > 1.3 ? "近端放量" : volRatio < 0.75 ? "近端缩量" : "量能平稳";

  /* (支撑/阻力已移至 flow 计算之后 — srlevels.js 三源共振版) */

  const dv = nd.derivs || {};

  /* --- BOLL 布林带 (20, 2) --- */
  const bb = bollinger(c, 20, 2);
  let boll = null;
  if (bb) {
    const pctB = (mid - bb.lower) / ((bb.upper - bb.lower) || 1);
    boll = {
      basis: r0(bb.basis), upper: r0(bb.upper), lower: r0(bb.lower),
      pctB: +(pctB * 100).toFixed(0), bandwidth: +(bb.bandwidth * 100).toFixed(2),
      pos: mid > bb.upper ? "突破上轨(超买)" : mid > bb.basis ? "中轨上方" : mid > bb.lower ? "中轨下方" : "跌破下轨(超卖)",
      bwTrend: bb.bandwidth > bb.bwAvg * 1.05 ? "开口·波动放大" : bb.bandwidth < bb.bwAvg * 0.95 ? "收口·波动收敛" : "带宽平稳",
    };
  }
  // ===== 技术指标: MACD / KDJ / 量价关系 / 恐惧贪婪 =====
  // MACD(12,26,9)
  const macdRaw = macdCalc(c);
  let macd = null, macdScore = 0;
  if (macdRaw) {
    const gold = macdRaw.prevHist < 0 && macdRaw.hist > 0;
    const dead = macdRaw.prevHist > 0 && macdRaw.hist < 0;
    macdScore = clamp(clamp((macdRaw.hist / mid) * 3000, -8, 8) + (gold ? 6 : dead ? -6 : 0) + (macdRaw.macd > 0 ? 3 : -3), -14, 14);
    macd = {
      macd: +macdRaw.macd.toFixed(1), signal: +macdRaw.signal.toFixed(1), hist: +macdRaw.hist.toFixed(1),
      state: `${gold ? "金叉" : dead ? "死叉" : macdRaw.hist >= 0 ? "绿柱" : "红柱"} · ${macdRaw.macd >= 0 ? "零轴上(多头)" : "零轴下(空头)"}`,
    };
  }
  // KDJ(9,3,3)
  const kdjRaw = kdjCalc(h, l, c);
  let kdj = null, kdjScore = 0;
  if (kdjRaw) {
    const gold = kdjRaw.prevK < kdjRaw.prevD && kdjRaw.k > kdjRaw.d;
    const dead = kdjRaw.prevK > kdjRaw.prevD && kdjRaw.k < kdjRaw.d;
    const ob = kdjRaw.j > 100 || kdjRaw.k > 80, os = kdjRaw.j < 0 || kdjRaw.k < 20;
    let ks = os ? 8 : ob ? -8 : 0;
    if (er >= 0.5) ks *= 0.5;            // 强趋势中弱化超买超卖
    kdjScore = clamp(ks + (gold ? 5 : dead ? -5 : 0), -12, 12);
    const bias = kdjRaw.k > kdjRaw.d + 1 ? "偏多" : kdjRaw.k < kdjRaw.d - 1 ? "偏空" : "中性";
    kdj = {
      k: +kdjRaw.k.toFixed(1), d: +kdjRaw.d.toFixed(1), j: +kdjRaw.j.toFixed(1),
      state: `${os ? "超卖" : ob ? "超买" : "中性"}${gold ? " · 金叉" : dead ? " · 死叉" : ""}`,
      bias,
    };
  }
  // 量价关系 (VPA + OBV)
  const vp = volPriceCalc(c, v);
  const vpScore = vp ? vp.score : 0;
  // 恐惧贪婪指数 (逆向情绪)
  const fg = nd.sentiment && nd.sentiment.fearGreed;
  let fearGreed = null, fgScore = 0;
  if (fg && isFinite(fg.value)) {
    fgScore = clamp((50 - fg.value) / 50 * 10, -10, 10);
    const zh = fg.value < 25 ? "极度恐惧" : fg.value < 45 ? "恐惧" : fg.value <= 55 ? "中性" : fg.value <= 75 ? "贪婪" : "极度贪婪";
    fearGreed = { value: fg.value, zh, bias: fg.value < 45 ? "逆向偏多" : fg.value > 55 ? "逆向偏空" : "中性" };
  }
  // 主动成交 taker 买卖 (动量确认)
  let taker = null, takerScore = 0;
  if (dv.taker && isFinite(dv.taker.buy)) {
    const tb = dv.taker.buy, ts2 = dv.taker.sell;
    const buyPct = (tb / (tb + ts2 || 1)) * 100;
    takerScore = clamp((buyPct - 50) * 0.4, -8, 8);
    taker = { buyPct: +buyPct.toFixed(0), ratio: +(ts2 ? tb / ts2 : 1).toFixed(2),
      bias: buyPct > 55 ? "主动买盘占优" : buyPct < 45 ? "主动卖盘占优" : "均衡" };
  }

  /* --- 趋势 / 状态 --- */
  const upStack = last(c) > ema21 && ema21 > ema50;
  const downStack = last(c) < ema21 && ema21 < ema50;
  const trend = upStack && slopePct > 0 ? "多头趋势"
    : downStack && slopePct < 0 ? "空头趋势"
    : "震荡/盘整";
  const regime = er >= 0.5 ? "趋势行情" : er <= 0.28 ? "区间盘整" : "过渡/转折";

  /* --- 多时间级别背离 (顶/底背离共振) --- */
  const divTF = nd.divMap || null;
  let divTFScore = 0;
  if (divTF) {
    let bull = 0, bear = 0;
    for (const k of Object.keys(divTF)) { if (divTF[k] === "底背离") bull++; if (divTF[k] === "顶背离") bear++; }
    divTFScore = clamp((bull - bear) * 3, -6, 6);
  }

  /* --- ADX 趋势强度/方向 (Wilder 14) --- */
  const adxRaw = adxCalc(h, l, c, 14);
  let adx = null, adxScore = 0;
  if (adxRaw) {
    const dirBull = adxRaw.pdi > adxRaw.mdi;
    const strength = adxRaw.adx >= 35 ? "强趋势" : adxRaw.adx >= 22 ? "趋势中" : "无趋势(震荡)";
    const k = clamp((adxRaw.adx - 18) / 24, 0, 1);            // ADX<18 不计分, 35+ 满权重
    adxScore = clamp((dirBull ? 1 : -1) * k * 6, -6, 6);
    adx = { adx: +adxRaw.adx.toFixed(1), pdi: +adxRaw.pdi.toFixed(1), mdi: +adxRaw.mdi.toFixed(1),
      dir: dirBull ? "多头" : "空头", strength };
  }

  /* --- 多时间级别趋势共振 (15m/1h/4h/日/周, 高级别权重更大) --- */
  const trendMap = nd.trendMap || null;
  let mtf = null, mtfScore = 0;
  if (trendMap) {
    const W = { "30m": 1.2, "1h": 1.5, "2h": 1.7, "4h": 2, "8h": 2.2, "1D": 2.5, "1W": 3 };
    let bullW = 0, bearW = 0, totW = 0, bullN = 0, bearN = 0, n = 0;
    for (const k2 of Object.keys(W)) {
      const t = trendMap[k2];
      if (!t) continue;
      n++; totW += W[k2];
      if (t === "多头") { bullW += W[k2]; bullN++; }
      else if (t === "空头") { bearW += W[k2]; bearN++; }
    }
    if (totW > 0) {
      mtfScore = clamp(((bullW - bearW) / totW) * 8, -8, 8);
      const bias = bullN >= bearN + 2 ? "多头共振" : bearN >= bullN + 2 ? "空头共振" : "分歧/混合";
      mtf = { map: trendMap, bullN, bearN, n, bias, score: Math.round(mtfScore) };
    }
  }

  /* --- SMC 聪明钱 --- */
  const smc = analyzeSMC(candles, mid, atrV);

  /* --- 清算热区 (Liquidation Levels) --- */
  const liq = analyzeLiquidations(candles, mid, atrV, ticker ? ticker.oi : null, coin.dec);

  /* --- 订单流 / 大额挂单墙 (盘口全深度) --- */
  const flow = analyzeOrderFlow(book, mid, atrV, Date.now(), { minAbs: coin.wallFloor, dec: coin.dec });

  /* --- 自然交易维度: 波段量能/量价背离/K线形态 (仅随收盘K变化) --- */
  const nat = analyzeNature(candles, atrV);

  /* --- 支撑/压力 v2: 枢轴 × 成交量分布HVN × 巨墙 共振 + 触碰验证 --- */
  const srDetail = computeSR(candles, mid, atrV, flow ? [...flow.above, ...flow.below] : [], coin.dec);
  const resistance = srDetail.resistance.map((x) => x.price);
  const support = srDetail.support.map((x) => x.price);
  const R1 = resistance[0], S1 = support[0];
  // 区间位置解耦: 用近60根宽域高低(与SMC同口径), 不绑最近微观S/R —
  // S1/R1 服务于入场/止盈锚点, posInRange 服务于"处于区间何处"的仓位逻辑
  const rgWin = Math.min(60, N);
  const rangeHigh = Math.max(...h.slice(-rgWin)), rangeLow = Math.min(...l.slice(-rgWin));
  const posInRange = clamp((mid - rangeLow) / ((rangeHigh - rangeLow) || 1), 0, 1); // 0=区间底, 1=区间顶

  /* --- VWAP (滚动20, ±1σ/±2σ 带) --- */
  const vwapRaw = vwapCalc(candles, 20);
  let vwap = null;
  if (vwapRaw) {
    const dist = ((mid - vwapRaw.vwap) / vwapRaw.vwap) * 100;
    vwap = {
      vwap: r0(vwapRaw.vwap), dist: +dist.toFixed(2),
      upper1: r0(vwapRaw.upper1), lower1: r0(vwapRaw.lower1),
      upper2: r0(vwapRaw.upper2), lower2: r0(vwapRaw.lower2),
      pos: mid > vwapRaw.upper2 ? "上轨上方·超伸(回归风险)"
        : mid > vwapRaw.vwap ? "VWAP 上方·多头占优"
        : mid > vwapRaw.lower2 ? "VWAP 下方·空头占优"
        : "下轨下方·超跌(反弹机会)",
    };
  }

  /* --- TradingView 风格技术评级 (振荡指标 + 均线组含VWAP 投票汇总) --- */
  const rating = tvRating(c, h, l, mid, {
    rsi, k: kdjRaw ? kdjRaw.k : 50, d: kdjRaw ? kdjRaw.d : 50,
    macd: macdRaw ? macdRaw.macd : 0, signal: macdRaw ? macdRaw.signal : 0,
    bollUpper: boll ? boll.upper : null, bollLower: boll ? boll.lower : null,
    vwap: vwapRaw ? vwapRaw.vwap : null,
  });

  /* =================== 综合评分 (评级主导, 正=偏多) =================== */
  let score = 0;
  score += Math.round(rating.overall * 30);             // 多指标技术评级 (主导)
  score += clamp((0.5 - posInRange) * 2 * 16, -16, 16); // 区间位置 (R/R 导向)
  if (divergence === "看涨背离") score += 8;
  if (divergence === "看跌背离") score -= 8;
  score += vpScore + fgScore + smc.score;               // 量价 + 情绪 + SMC
  score += divTFScore;                                   // 多级别背离共振
  score += adxScore + mtfScore;                          // ADX 趋势方向×强度 + 多级别趋势共振
  if (liq && liq.magnet) score += clamp(((liq.magnet.upPct - 50) / 50) * 5, -5, 5);  // 清算磁吸偏向
  if (flow) score += flow.score;                          // 订单流近端失衡

  /* =================== 八因子共识 (独立因子组投票) =================== */
  const vote = (v, min) => (v == null ? null : v >= min ? 1 : v <= -min ? -1 : 0);
  const magnetV = liq && liq.magnet ? (liq.magnet.upPct - 50) / 50 * 5 : null;
  const divCombined = (divergence === "看涨背离" ? 8 : divergence === "看跌背离" ? -8 : 0) + divTFScore;
  const groupList = [
    { name: "评级", vote: vote(rating.overall, 0.1) },
    { name: "趋势", vote: vote(adxScore + mtfScore, 3) },
    { name: "结构", vote: vote(smc.score, 4) },
    { name: "量价", vote: vp ? vote(vpScore, 4) : null },
    { name: "情绪", vote: fearGreed ? vote(fgScore, 3) : null },
    { name: "背离", vote: vote(divCombined, 3) },
    { name: "磁吸", vote: vote(magnetV, 1.5) },
    { name: "订单流", vote: flow ? vote(flow.score, 2.5) : null },
  ];
  const active = groupList.filter((g) => g.vote != null);
  const bullG = active.filter((g) => g.vote === 1).length;
  const bearG = active.filter((g) => g.vote === -1).length;
  const confluence = { bull: bullG, bear: bearG, total: active.length, list: groupList };

  /* =================== 方向 + 双重门控 (分数 × 共识) =================== */
  let dirType = score >= 17 ? "long" : score <= -17 ? "short" : "flat";   // 阈值随因子预算等比校准
  let gateNote = "";
  if (dirType === "long" && !(bullG >= 4 && bullG - bearG >= 3)) { dirType = "flat"; gateNote = "因子共识不足"; }
  if (dirType === "short" && !(bearG >= 4 && bearG - bullG >= 3)) { dirType = "flat"; gateNote = "因子共识不足"; }
  const ranging = regime === "区间盘整";
  if (dirType === "long" && ranging && !(posInRange <= 0.40 || rsi < 30)) dirType = "flat";
  if (dirType === "short" && ranging && !(posInRange >= 0.60 || rsi > 70)) dirType = "flat";
  const strategyTF = tf === "1h" || tf === "2h" || tf === "4h";  // 交易策略在 1h–4h 范围 (1h/2h/4h) 生成
  if (!strategyTF) { dirType = "flat"; gateNote = "分析级别"; }   // 非策略级别一律标注, 便于界面解释

  /* =================== 六维信号条件 + 两级分层门 ===================
     前瞻(①空间 ②量能趋势 ③K线过程 ④订单簿) ≥3 → 允许进入"预备";
     决策(⑥K线组合 必须 + (⑤量价背离确认 或 共识≥5组)) → 才"确认"开火。 */
  const STREAK_NEED = 2;                                   // K线组合门槛 (可调 3 更保守)
  const buildConds = (d) => {
    const isS = d === "short";
    const list = [];
    const nearLvl = isS ? (R1 && R1 - mid <= 0.6 * atrV) : (S1 && mid - S1 <= 0.6 * atrV);
    const wallNear = !!(flow && (isS ? flow.above : flow.below).some((x) => x.notional >= coin.megaWall && Math.abs(x.price - mid) <= 0.9 * atrV));
    const posOK = isS ? posInRange >= 0.72 : posInRange <= 0.28;
    const c1 = posOK || nearLvl || wallNear;
    list.push({ id: 1, name: "空间", tier: "前瞻", ok: c1, desc: c1 ? (posOK ? `触及区间${isS ? "上" : "下"}沿 (${Math.round(posInRange * 100)}%)` : nearLvl ? `贴近 ${isS ? "R1" : "S1"} 关键位` : `贴近巨型${isS ? "卖" : "买"}墙`) : `未及关键区 (${Math.round(posInRange * 100)}%)` });
    const decay = nat ? (isS ? nat.upDecay.chain : nat.downDecay.chain) : 0;
    const c2 = decay >= 3;
    list.push({ id: 2, name: "量能趋势", tier: "前瞻", ok: c2, desc: nat ? `${decay}波${isS ? "上行" : "下行"}量能递减${c2 ? "" : " (需≥3)"}` : "数据不足" });
    const wm = nat ? (isS ? nat.wick.upperX : nat.wick.lowerX) : 0;
    const c3 = wm >= 2;
    list.push({ id: 3, name: "K线过程", tier: "前瞻", ok: c3, desc: c3 ? `长${isS ? "上" : "下"}影 ${wm}x` : `无${isS ? "上" : "下"}影信号 (${wm}x)` });
    const wallBig = flow ? (isS ? flow.above : flow.below).find((x) => x.notional >= coin.megaWall) : null;
    const cxl = flow && flow.cancels && flow.cancels.length ? flow.cancels[0] : null;
    const c4 = !!(wallBig || cxl);
    list.push({ id: 4, name: "订单簿", tier: "前瞻", ok: c4, desc: wallBig ? `${isS ? "上方卖" : "下方买"}墙 ${wallBig.notionalStr}` : cxl ? `撤单事件 (${cxl.notionalStr})` : "无异常" });
    const dvv = nat ? (isS ? nat.divTop : nat.divBot) : null;
    const divOk = !!(dvv && dvv.ok);
    list.push({ id: 5, name: "量价背离", tier: "决策", ok: divOk, desc: dvv && typeof dvv.pct === "number" ? (dvv.pct < 0 ? `${dvv.pct}% ${divOk ? "确认 (阈值30%)" : "不足30%阈值"}` : `新${isS ? "高" : "低"}放量 (+${dvv.pct}%, 无背离)`) : (dvv && dvv.reason ? dvv.reason : "无同向背离") });
    const stk = nat ? (isS ? nat.streak.bear : nat.streak.bull) : 0;
    const comboOk = stk >= STREAK_NEED;
    list.push({ id: 6, name: "K线组合", tier: "决策", ok: comboOk, desc: `${stk}根连续${isS ? "阴" : "阳"}线${comboOk ? "" : ` (需≥${STREAK_NEED})`}` });
    return { list, leading: list.slice(0, 4).filter((x) => x.ok).length, comboOk, divOk, streakNow: stk, divPct: dvv ? dvv.pct : null };
  };
  const watchDir = dirType !== "flat" ? dirType : score < 0 ? "short" : "long";
  const condPack = nat ? buildConds(watchDir) : null;
  let tier = null, missingList = [];
  if (dirType !== "flat" && condPack) {
    const agreeN = dirType === "long" ? bullG : bearG;
    if (condPack.leading < 3) { dirType = "flat"; gateNote = `前瞻条件不足 (${condPack.leading}/4)`; }
    else if (condPack.comboOk && (condPack.divOk || agreeN >= 5)) tier = "确认";
    else {
      tier = "预备";
      if (!condPack.comboOk) missingList.push(`⑥连续${STREAK_NEED}根${dirType === "short" ? "阴" : "阳"}线 (现${condPack.streakNow}根)`);
      if (!condPack.divOk && agreeN < 5) missingList.push(`⑤量价背离≤-30% (现${condPack.divPct == null ? "无" : condPack.divPct + "%"}) 或 共识≥5组 (现${agreeN}组)`);
    }
  }

  /* =================== 入场 / 止损 / 止盈 =================== */
  const buf = Math.max(0.6 * atrV, 0.0015 * mid);
  let entryLow, entryHigh, sl, tp1, tp2, label, tpBasis = "sr";

  let anchorName = "";
  if (dirType === "long") {
    // 回踩锚点: 在可达范围(≤1.2×ATR)内取最深的价值区 → 入场更优, R/R 最大化
    const cands = [{ p: ranging ? S1 : Math.min(mid, ema21), n: ranging ? "S1" : "均线" }];
    if (vwapRaw && vwapRaw.vwap < mid && mid - vwapRaw.vwap <= 1.2 * atrV) cands.push({ p: vwapRaw.vwap, n: "VWAP" });
    if (smc.demandOB && smc.demandOB[1] < mid && mid - smc.demandOB[1] <= 1.2 * atrV) cands.push({ p: smc.demandOB[1], n: "需求OB" });
    if (S1 < mid && mid - S1 <= 1.2 * atrV) cands.push({ p: S1, n: "S1" });
    const best = cands.reduce((a, b) => (b.p < a.p ? b : a));
    const pivotEntry = best.p; anchorName = best.n;
    entryLow = pivotEntry - 0.15 * atrV;
    entryHigh = Math.min(mid * 1.0008, pivotEntry + 0.35 * atrV);
    if (entryHigh <= entryLow) entryHigh = entryLow + 0.4 * atrV;
    const slBase = support.find((s) => s < entryLow) ?? entryLow - 1.2 * atrV;
    sl = slBase - buf;
    tp1 = resistance.find((r) => r > entryHigh + 0.5 * atrV) ?? entryHigh + 2 * atrV;
    tp2 = resistance.find((r) => r > tp1 + 0.5 * atrV) ?? tp1 + 2 * atrV;
    label = ranging ? "区间低位承接" : "顺势回踩做多";
  } else if (dirType === "short") {
    const cands = [{ p: ranging ? R1 : Math.max(mid, ema21), n: ranging ? "R1" : "均线" }];
    if (vwapRaw && vwapRaw.vwap > mid && vwapRaw.vwap - mid <= 1.2 * atrV) cands.push({ p: vwapRaw.vwap, n: "VWAP" });
    if (smc.supplyOB && smc.supplyOB[0] > mid && smc.supplyOB[0] - mid <= 1.2 * atrV) cands.push({ p: smc.supplyOB[0], n: "供给OB" });
    if (R1 > mid && R1 - mid <= 1.2 * atrV) cands.push({ p: R1, n: "R1" });
    const best = cands.reduce((a, b) => (b.p > a.p ? b : a));
    const pivotEntry = best.p; anchorName = best.n;
    entryHigh = pivotEntry + 0.15 * atrV;
    entryLow = Math.max(mid * 0.9992, pivotEntry - 0.35 * atrV);
    if (entryLow >= entryHigh) entryLow = entryHigh - 0.4 * atrV;
    const slBase = resistance.find((r) => r > entryHigh) ?? entryHigh + 1.2 * atrV;
    sl = slBase + buf;
    tp1 = support.find((s) => s < entryLow - 0.5 * atrV) ?? entryLow - 2 * atrV;
    tp2 = support.find((s) => s < tp1 - 0.5 * atrV) ?? tp1 - 2 * atrV;
    label = ranging ? "区间高位反手" : "顺势反弹做空";
  }

  /* --- 清算池增强: 分批止盈(近/弱池减半, 强池清仓) + 止损避开反向清算池 --- */
  let tp1Pct = 50, tp2Pct = 50, slBasis = "sr", tp1Str = null, tp2Str = null;
  if (dirType === "long" && liq) {
    // 止盈: 上方空头清算池 (轧空磁吸) — 近池减半, 强池清仓
    const mags = liq.above.filter((m) => m.strength >= 30 && m.price > entryHigh + 0.4 * atrV).sort((a, b) => a.price - b.price);
    if (mags.length) {
      const near = mags[0];
      const further = mags.filter((m) => m.price > near.price + 0.3 * atrV);
      const strong = further.length ? further.slice().sort((a, b) => b.strength - a.strength)[0] : null;
      tp1 = near.price - 0.1 * atrV;                                          // 近(弱)池: 略提前, 减半
      tp2 = strong ? strong.price - 0.1 * atrV : Math.max(tp1 + 1.4 * atrV, tp1 * 1.012);  // 强池: 清仓
      tpBasis = "liq"; tp1Str = near.strength; tp2Str = strong ? strong.strength : null;
    }
    // 止损: 避开下方多头清算池 (止损正前方有强池则移到池下方, 防被扫)
    const pool = liq.below.filter((m) => m.strength >= 30 && m.price < sl && m.price >= sl - 0.7 * atrV).sort((a, b) => b.price - a.price)[0];
    if (pool) { sl = pool.price - buf - 0.1 * atrV; slBasis = "liq"; }
  } else if (dirType === "short" && liq) {
    const mags = liq.below.filter((m) => m.strength >= 30 && m.price < entryLow - 0.4 * atrV).sort((a, b) => b.price - a.price);
    if (mags.length) {
      const near = mags[0];
      const further = mags.filter((m) => m.price < near.price - 0.3 * atrV);
      const strong = further.length ? further.slice().sort((a, b) => b.strength - a.strength)[0] : null;
      tp1 = near.price + 0.1 * atrV;
      tp2 = strong ? strong.price + 0.1 * atrV : Math.min(tp1 - 1.4 * atrV, tp1 * 0.988);
      tpBasis = "liq"; tp1Str = near.strength; tp2Str = strong ? strong.strength : null;
    }
    // 止损: 避开上方空头清算池 (止损正前方有强池则移到池上方)
    const pool = liq.above.filter((m) => m.strength >= 30 && m.price > sl && m.price <= sl + 0.7 * atrV).sort((a, b) => a.price - b.price)[0];
    if (pool) { sl = pool.price + buf + 0.1 * atrV; slBasis = "liq"; }
  }

  /* --- 超大挂单墙 止盈封顶 (墙前止盈, 与清算池锚定同款): 巨墙难一次吃穿,
         TP 若越过墙则回收到墙前 0.12×ATR, 提高成交概率 --- */
  let tpWall = null;
  const MEGA = coin.megaWall;                                          // 参与封顶的墙: ≥$200万
  if (dirType === "long" && flow && flow.above.length) {
    const walls = flow.above.filter((w) => w.notional >= MEGA && w.price > entryHigh + 0.3 * atrV).sort((a, b) => a.price - b.price);
    if (walls.length) {
      const w1 = walls[0];
      if (tp1 > w1.price - 0.12 * atrV) { tp1 = w1.price - 0.12 * atrV; tpWall = { price: w1.price, notionalStr: w1.notionalStr, side: "ask" }; }
      const w2 = walls.find((w) => w.price > tp1 + 0.3 * atrV) || w1;
      if (tp2 > w2.price - 0.12 * atrV) { tp2 = w2.price - 0.12 * atrV; tpWall = tpWall || { price: w2.price, notionalStr: w2.notionalStr, side: "ask" }; }
      if (tp2 < tp1) tp2 = tp1;
    }
  } else if (dirType === "short" && flow && flow.below.length) {
    const walls = flow.below.filter((w) => w.notional >= MEGA && w.price < entryLow - 0.3 * atrV).sort((a, b) => b.price - a.price);
    if (walls.length) {
      const w1 = walls[0];
      if (tp1 < w1.price + 0.12 * atrV) { tp1 = w1.price + 0.12 * atrV; tpWall = { price: w1.price, notionalStr: w1.notionalStr, side: "bid" }; }
      const w2 = walls.find((w) => w.price < tp1 - 0.3 * atrV) || w1;
      if (tp2 < w2.price + 0.12 * atrV) { tp2 = w2.price + 0.12 * atrV; tpWall = tpWall || { price: w2.price, notionalStr: w2.notionalStr, side: "bid" }; }
      if (tp2 > tp1) tp2 = tp1;
    }
  }

  let rr1 = 0, rr2 = 0, entryMid = mid;
  if (dirType !== "flat") {
    entryMid = (entryLow + entryHigh) / 2;
    const riskAbs = Math.abs(entryMid - sl);
    rr1 = riskAbs ? Math.abs(tp1 - entryMid) / riskAbs : 0;
    rr2 = riskAbs ? Math.abs(tp2 - entryMid) / riskAbs : 0;
    if (rr1 < 1.8) { dirType = "flat"; label = "等待更优结构 (R/R<1.8 不达标)"; }
  }
  const rrBlend = dirType !== "flat" ? +((0.5 * rr1 + 0.5 * rr2)).toFixed(1) : 0;   // 分批加权综合RR
  const breakeven = rrBlend > 0 ? Math.round(100 / (1 + rrBlend)) : 0;              // 打平所需胜率%

  /* =================== 信心 / 杠杆 / 仓位 =================== */
  let confidence;
  const mag = Math.abs(score);
  if (dirType === "flat") confidence = mag < 17 ? 1 : 2;
  else {
    const aligned = (dirType === "long" && trend === "多头趋势") || (dirType === "short" && trend === "空头趋势");
    const counter = (dirType === "long" && trend === "空头趋势") || (dirType === "short" && trend === "多头趋势");
    let conf = mag >= 80 ? 3 : mag >= 53 ? 2 : mag >= 28 ? 1 : 0; // 综合强度 0..3 (随预算校准)
    if (aligned) conf += 1;
    if (counter) conf -= 1;
    if (mtf) {                                               // 多级别趋势共振加成/冲突降级
      if (dirType === "long" && mtf.bias === "多头共振") conf += 1;
      if (dirType === "short" && mtf.bias === "空头共振") conf += 1;
      if (dirType === "long" && mtf.bias === "空头共振") conf -= 1;
      if (dirType === "short" && mtf.bias === "多头共振") conf -= 1;
    }
    const agreeG = dirType === "long" ? bullG : bearG;
    if (agreeG >= 6) conf += 1;                              // 因子高度共识
    if (rr1 >= 2.5) conf += 1;
    if (rr1 < 1.7) conf -= 1;
    confidence = clamp(conf + 1, 1, 5);
    if (agreeG < 5) confidence = Math.min(confidence, 3);    // 共识不足封顶3星
  }

  const profiles = {
    "保守": { lev: [2, 3], pos: [5, 15], riskPct: 0.5 },
    "均衡": { lev: [3, 5], pos: [10, 20], riskPct: 1.0 },
    "进取": { lev: [5, 10], pos: [20, 40], riskPct: 1.5 },
  };
  const prof = profiles[risk] || profiles["均衡"];
  // 波动越大 / 信心越低 → 取低端
  const volFac = clamp(1 - (atrPct - 0.5) / 1.0, 0, 1);   // atr 0.5%→1, 1.5%→0
  const confFac = clamp((confidence - 1) / 4, 0, 1);
  const t = clamp(0.5 * volFac + 0.5 * confFac, 0, 1);
  let levHi = Math.round(prof.lev[0] + (prof.lev[1] - prof.lev[0]) * t);
  // 安全帽: 止损须先于爆仓触发 (留 20% 余量)
  let capped = false;
  if (dirType !== "flat") {
    const slDistPct = Math.abs(entryMid - sl) / entryMid;
    const maxSafeLev = Math.floor(0.8 / slDistPct);
    if (maxSafeLev < levHi) { levHi = Math.max(prof.lev[0], maxSafeLev); capped = true; }
  }
  const leverage = `${prof.lev[0]}–${levHi}×`;
  const posHi = Math.round(prof.pos[0] + (prof.pos[1] - prof.pos[0]) * confFac);
  const position = `${prof.pos[0]}–${posHi}%`;
  // 风险预算: 单笔最大亏损 = riskPct% 权益; 名义仓位 = 风险预算 ÷ 止损距离
  let riskPct = prof.riskPct, notionalPct = 0, expectedGainPct = 0, manage = "";
  if (dirType !== "flat") {
    const slDist = Math.abs(entryMid - sl) / entryMid;
    notionalPct = Math.round(clamp(riskPct / 100 / slDist * 100, 5, Math.min(300, levHi * 100 * 0.8)));
    expectedGainPct = +(riskPct * rrBlend).toFixed(1);
    manage = `触及TP1减半落袋后, 剩余止损上移至入场价(保本), 让利润奔TP2; 收盘价破止损立即离场`;
  }

  /* --- 两级信号: 分批执行计划(确认) / 预备降级(不开火, 出预览) --- */
  const f0 = (n) => r0(n).toLocaleString("en-US");
  let setup = null, batches = [];
  if (dirType !== "flat" && tier === "确认") {
    const isS2 = dirType === "short";
    const b3 = isS2 ? (liq && liq.nearestBelow ? liq.nearestBelow.price : tp1) : (liq && liq.nearestAbove ? liq.nearestAbove.price : tp1);
    batches = [
      { k: "批1·试仓", v: `50%风险预算 · ${isS2 ? "反抽" : "回踩"} ${f0(entryLow)}–${f0(entryHigh)} 进场 · 止损 ${f0(sl)}` },
      { k: "批2·加仓", v: `${isS2 ? `跌破 S1 ${f0(S1)}` : `突破 R1 ${f0(R1)}`} 加至100%预算 · 止损移至入场价` },
      { k: "批3·追仓", v: `放量${isS2 ? "跌破" : "突破"} ${f0(b3)} 追仓 · 止损移至${isS2 ? "批2位(S1)" : "批2位(R1)"}` },
    ];
  } else if (tier === "预备") {
    setup = { dir: dirType, entryLow: r0(entryLow), entryHigh: r0(entryHigh), sl: r0(sl), tp1: r0(tp1), missing: missingList };
    label = `预备${dirType === "short" ? "做空" : "做多"} · 等待决策条件`;
    confidence = Math.min(confidence, 2);
    dirType = "flat";
    gateNote = "预备";
  }

  /* =================== 文案 =================== */
  const tfLabel = { "30m": "30分钟", "1h": "1小时", "2h": "2小时", "4h": "4小时", "8h": "8小时", "1D": "日线", "1W": "周线" }[tf] || tf;
  const f = (n) => r0(n).toLocaleString("en-US");

  let trigger, invalidation, altPlan = "";
  if (dirType === "long") {
    trigger = `回踩${anchorName ? anchorName + "区 " : " "}${f(entryLow)}–${f(entryHigh)} 企稳, ${tf} 出现下影线/看涨吞没再进场${rsi < 35 ? " (RSI 已偏超卖)" : ""}`;
    invalidation = `${tfLabel}收盘跌破 ${f(sl)} 则多头结构失效`;
    altPlan = `若先冲高至 ${f(R1)} 受阻, 可转看回踩`;
  } else if (dirType === "short") {
    trigger = `反抽${anchorName ? anchorName + "区 " : " "}${f(entryLow)}–${f(entryHigh)} 受压, ${tf} 出现上影线/看跌吞没再进场${rsi > 65 ? " (RSI 已偏超买)" : ""}`;
    invalidation = `${tfLabel}收盘站稳 ${f(sl)} 上方则做空逻辑失效`;
    altPlan = `若先回落至 ${f(S1)} 获支撑, 可转看反弹`;
  } else {
    const edge = posInRange < 0.5 ? `阻力 ${f(R1)}` : `支撑 ${f(S1)}`;
    trigger = gateNote === "分析级别"
      ? `当前${tfLabel}为分析级别 — 交易策略仅在 1/2/4小时 级别生成, 本级别指标仅作趋势与结构参考`
      : gateNote === "预备"
      ? `前瞻条件已满足 (${condPack ? condPack.leading : "?"}/4) — 待触发: ${missingList.join("; ")} · 入场预览 ${f(setup.entryLow)}–${f(setup.entryHigh)}, 参考止损 ${f(setup.sl)}`
      : `${gateNote ? gateNote + (gateNote === "因子共识不足" ? ` (${confluence.bull}多/${confluence.bear}空, 需≥4且净差≥3)` : "") + "; " : ""}现价处于区间 ${Math.round(posInRange * 100)}% 位置; 等待触及${edge}边缘或因子共识形成再介入`;
    invalidation = "—";
    altPlan = `参考: 上沿 ${f(R1)} 做空 / 下沿 ${f(S1)} 做多`;
  }

  const note = `${volTrend} (近端均量 ${recentVol.toFixed(0)} BTC); ${tfLabel} ATR 波动 ${atrPct.toFixed(2)}%`;

  return {
    price: r0(mid), ts: new Date(ticker.t || Date.now()).toISOString(),
    change24h: +(ticker.change * 100).toFixed(2), high24h: r0(ticker.high), low24h: r0(ticker.low),
    regime, trend, rsi: +rsi.toFixed(1), rsiZone: rsiZoneLabel(rsi),
    atrPct: +atrPct.toFixed(2), divergence,
    support, resistance, score: Math.round(score),
    taker, smc, macd, kdj, vp, fearGreed, boll, rating, vwap, liq, divTF, adx, mtf, flow, srDetail,
    spark: c.slice(-24).map(r0),
    signal: {
      dir: dirType === "long" ? "做多" : dirType === "short" ? "做空" : "观望",
      dirType, label, confidence, timeframe: tfLabel,
      entryLow: dirType === "flat" ? S1 : r0(entryLow),
      entryHigh: dirType === "flat" ? R1 : r0(entryHigh),
      sl: dirType === "flat" ? null : r0(sl),
      tp1: dirType === "flat" ? null : r0(tp1),
      tp2: dirType === "flat" ? null : r0(tp2),
      tpBasis: dirType === "flat" ? null : tpBasis,
      slBasis: dirType === "flat" ? null : slBasis,
      confluence, rrBlend, breakeven, riskPct, notionalPct, expectedGainPct, manage,
      conditions: condPack ? condPack.list : null, watchDir, tier, setup, batches,
      tpWall: dirType === "flat" ? null : tpWall,
      anchorName: dirType === "flat" ? "" : anchorName, gateNote,
      tp1Pct, tp2Pct, tp1Str, tp2Str,
      rr1: +rr1.toFixed(1), rr2: +rr2.toFixed(1),
      leverage, position, trigger, invalidation, altPlan,
      cappedNote: capped ? "杠杆已按止损距离下调以确保止损先于爆仓" : "",
    },
  };
}
