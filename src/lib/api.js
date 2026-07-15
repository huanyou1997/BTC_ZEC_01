/* =====================================================================
   api.js — 编排层 (双源: Bitget 主 → Binance 备援)
   主数据 ← Bitget REST 播种(实时由 ws.js 推送); Bitget 失败自动切 Binance;
   两者皆失败才抛错。恐惧贪婪 ← alternative.me (降级缓存);
   多时间级别背离 ← 各级别小K线集; 2h/8h 由 1h/4h 本地合成(Bitget) 或 币安原生。
   ===================================================================== */
import { fetchBitgetSeed, fetchBitgetCandles } from "./bitget.js";
import { fetchBinanceSeed, fetchBinanceCandles } from "./binance.js";
import { coinCfg, DEFAULT_COIN } from "./coins.js";
import { fetchFearGreed } from "./sentiment.js";
import { divergenceOf, trendOf } from "./indicators.js";

const TFS = ["30m", "1h", "2h", "4h", "8h", "1D", "1W"];

/* --- 最近有效值缓存 (fg 全局; 多级别附加数据按 币种:级别 键控) --- */
const TTL = { fg: 12 * 3600 * 1000, tfx: 10 * 60 * 1000 };
const _c = { fg: { v: null, t: 0 }, tfx: { v: null, t: 0, key: "" } };
const cGet = (k, key) => { const c = _c[k]; return c.v != null && Date.now() - c.t < TTL[k] && (key === undefined || c.key === key) ? c.v : null; };
const cSet = (k, v, key) => { _c[k] = { v, t: Date.now(), key }; };

async function seedAny(tf, cfg) {
  try { const s = await fetchBitgetSeed(tf, cfg.id); return { ...s, src: "bitget" }; }
  catch (e1) {
    try { return await fetchBinanceSeed(tf, cfg.binance); }        // src: "binance"
    catch { throw e1; }                                             // 报主源错误更有诊断价值
  }
}
async function candlesAny(tf, limit, cfg) {
  try { return await fetchBitgetCandles(tf, limit, cfg.id); }
  catch { return fetchBinanceCandles(tf, limit, cfg.binance); }
}

async function fetchTFExtras(currentTf, seedCandles, cfg) {
  const others = TFS.filter((t) => t !== currentTf);
  const results = await Promise.allSettled(others.map((t) => candlesAny(t, 80, cfg)));
  const divMap = {}, trendMap = {};
  divMap[currentTf] = divergenceOf(seedCandles);
  trendMap[currentTf] = trendOf(seedCandles);
  others.forEach((t, i) => {
    const ck = results[i].status === "fulfilled" ? results[i].value : null;
    divMap[t] = ck ? divergenceOf(ck) : null;   // null=抓取失败(可用缓存补), "无"=真无背离
    trendMap[t] = ck ? trendOf(ck) : null;
  });
  return { divMap, trendMap };
}

export async function fetchAll(tf, coinId = DEFAULT_COIN) {
  const cfg = coinCfg(coinId);
  const [seedR, fgR] = await Promise.allSettled([seedAny(tf, cfg), fetchFearGreed()]);
  if (seedR.status !== "fulfilled") throw seedR.reason || new Error("行情获取失败");
  const seed = seedR.value;
  let fearGreed = fgR.status === "fulfilled" ? fgR.value : null;
  if (fearGreed) cSet("fg", fearGreed); else fearGreed = cGet("fg");
  const tfxKey = `${coinId}:${tf}`;
  let divMap = null, trendMap = null;
  try {
    const ex = await fetchTFExtras(tf, seed.candles, cfg);
    const cached = cGet("tfx", tfxKey);
    divMap = { ...ex.divMap }; trendMap = { ...ex.trendMap };
    if (cached) for (const k of TFS) {                       // 逐级别: 本轮失败(null)用最近有效值补
      if (divMap[k] == null && cached.divMap && cached.divMap[k] != null) divMap[k] = cached.divMap[k];
      if (trendMap[k] == null && cached.trendMap && cached.trendMap[k] != null) trendMap[k] = cached.trendMap[k];
    }
    cSet("tfx", { divMap, trendMap }, tfxKey);
  } catch {
    const cached = cGet("tfx", tfxKey);
    if (cached) { divMap = cached.divMap; trendMap = cached.trendMap; }
  }
  const ticker = { ...seed.ticker };
  const funding = ticker.funding; delete ticker.funding;
  return {
    ticker, candles: seed.candles, book: seed.book,
    derivs: { funding, taker: seed.taker },
    sentiment: { fearGreed },
    divMap, trendMap,
    src: seed.src || "bitget", coin: coinId,
  };
}
