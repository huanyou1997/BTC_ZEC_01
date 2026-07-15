/* =====================================================================
   stabilizer.js — 信号稳定器 (滞回状态机 + 计划钉住)
   解决"刷新时策略消失/抖动":
   · 开仓用严阈值(引擎), 维持用宽阈值(退出带 |score|≥12);
   · 计划一旦生成即"钉住"(入场/止损/止盈锁定), 不随每个 tick 重推导;
   · 观望抖动/数据源掉线 → "维持"而非消失(数据退化宽限 5 轮, 普通 2 轮);
   · 反向信号需连续 REST 轮确认(高信心 1 轮, 否则 2 轮)才切换;
   · 硬性失效即时放行: 触及止损 / 达到 TP2 / 级别·风险切换;
   · 同向结构显著改善(rr1 提升≥0.4)才升级计划并重新钉住。
   纯函数: stabilize(fresh, prevState, ctx) → { state, signal }。
   ctx = { kind: "seed"(60s REST) | "live"(WS tick), now, tf, risk }。
   live tick 永不释放计划(防毫秒级闪烁), 只有硬性失效例外。
   ===================================================================== */

const EXIT_BAND = 12;      // 维持退出带: |score| ≥ 12 视为动能仍在
const GRACE_SEEDS = 2;     // 普通观望宽限 (REST 轮)
const GRACE_DEGRADED = 5;  // 数据退化宽限 (REST 轮)

export function stabilize(fresh, prev, ctx) {
  const raw = fresh.signal;
  const now = ctx.now || Date.now();
  const total = raw.confluence ? raw.confluence.total : 0;

  /* --- 六维条件变化追踪: 仅 seed 轮更新; ok 翻转记时间, 30分钟内显示 变强/变弱 --- */
  let condMeta = prev && prev.condMeta ? prev.condMeta : {};
  if (ctx.kind === "seed" && raw.conditions) {
    const nm = {};
    for (const c of raw.conditions) {
      const pm = condMeta[c.id];
      nm[c.id] = !pm ? { ok: c.ok, changedAt: 0 } : pm.ok !== c.ok ? { ok: c.ok, changedAt: now } : pm;
    }
    condMeta = nm;
  }
  const condChanges = {};
  for (const id of Object.keys(condMeta)) {
    const m = condMeta[id];
    condChanges[id] = m.changedAt && now - m.changedAt < 30 * 60 * 1000 ? (m.ok ? "变强" : "变弱") : "不变";
  }
  const out = (signal, patch, state) => ({
    state: { ...state, condMeta },
    signal: { ...signal, conditions: raw.conditions || signal.conditions || null, watchDir: raw.watchDir || signal.watchDir || null, condChanges, ...patch },
  });

  /* --- 无历史 / 级别·风险切换 → 重置并采纳当前 --- */
  if (!prev || prev.tf !== ctx.tf || prev.risk !== ctx.risk) {
    const pinnedAt = raw.dirType !== "flat" ? now : null;
    const state = { tf: ctx.tf, risk: ctx.risk, signal: raw, pinnedAt, confTotal: total, flatSeeds: 0, pendingFlip: null };
    return out(raw, { pinnedAt, held: false, holdReason: "", pendingFlip: null }, state);
  }

  const pin = prev.signal;

  /* --- 之前无方向: 新方向直接钉住, 否则透传 --- */
  if (!pin || pin.dirType === "flat") {
    if (raw.dirType !== "flat") {
      const state = { ...prev, signal: raw, pinnedAt: now, confTotal: total, flatSeeds: 0, pendingFlip: null };
      return out(raw, { pinnedAt: now, held: false, holdReason: "", pendingFlip: null }, state);
    }
    const state = { ...prev, signal: raw, pinnedAt: null, flatSeeds: 0, pendingFlip: null, confTotal: total || prev.confTotal };
    return out(raw, { pinnedAt: null, held: false, holdReason: "", pendingFlip: null }, state);
  }

  /* ===== 已有钉住计划 ===== */
  const price = fresh.price;
  const isLong = pin.dirType === "long";

  /* --- 硬性失效 (任何 tick 即时生效) --- */
  const slHit = isLong ? price <= pin.sl : price >= pin.sl;
  const tpDone = isLong ? price >= pin.tp2 : price <= pin.tp2;
  if (slHit || tpDone) {
    const reason = slHit ? "止损触发·计划结束" : "目标达成·计划完成";
    const pinnedAt = raw.dirType !== "flat" ? now : null;
    const state = { ...prev, signal: raw, pinnedAt, confTotal: total, flatSeeds: 0, pendingFlip: null };
    return out(raw, { pinnedAt, held: false, holdReason: reason, pendingFlip: null }, state);
  }

  /* --- 同向: 保持钉住; 结构显著改善才升级 --- */
  if (raw.dirType === pin.dirType) {
    let signal = pin, pinnedAt = prev.pinnedAt;
    if ((raw.rr1 || 0) >= (pin.rr1 || 0) + 0.4) { signal = raw; pinnedAt = now; }   // 计划升级(更优盈亏比)
    const state = { ...prev, signal, pinnedAt, flatSeeds: 0, pendingFlip: null, confTotal: total || prev.confTotal };
    return out(signal, { confluence: raw.confluence || signal.confluence, pinnedAt, held: false, holdReason: "", pendingFlip: null }, state);
  }

  /* --- 反向: 需连续 seed 确认 (信心≥4 只需1轮) --- */
  if (raw.dirType !== "flat") {
    const need = raw.confidence >= 4 ? 1 : 2;
    const prevHave = prev.pendingFlip && prev.pendingFlip.dir === raw.dirType ? prev.pendingFlip.have : 0;
    const have = prevHave + (ctx.kind === "seed" ? 1 : 0);
    if (have >= need) {
      const state = { ...prev, signal: raw, pinnedAt: now, confTotal: total, flatSeeds: 0, pendingFlip: null };
      return out(raw, { pinnedAt: now, held: false, holdReason: "", pendingFlip: null }, state);
    }
    const pf = { dir: raw.dirType, have, need };
    const state = { ...prev, flatSeeds: 0, pendingFlip: pf };
    return out(pin, { confluence: raw.confluence || pin.confluence, pinnedAt: prev.pinnedAt, held: true, holdReason: "反向信号确认中", pendingFlip: pf }, state);
  }

  /* --- 当前观望: 滞回维持判定 --- */
  const sameSign = isLong ? fresh.score >= EXIT_BAND : fresh.score <= -EXIT_BAND;
  const degraded = total > 0 && total < prev.confTotal;      // 因子组掉线(数据源抖动)
  let flatSeeds = prev.flatSeeds || 0;
  if (ctx.kind === "seed") flatSeeds = sameSign ? 0 : flatSeeds + 1;
  const grace = degraded ? GRACE_DEGRADED : GRACE_SEEDS;
  if (sameSign || flatSeeds < grace) {
    const reason = sameSign ? "信号维持·动能未破退出带" : degraded ? "信号维持·数据源抖动" : "信号维持·观察窗口内";
    const state = { ...prev, flatSeeds, pendingFlip: null };
    return out(pin, { confluence: raw.confluence || pin.confluence, pinnedAt: prev.pinnedAt, held: true, holdReason: reason, pendingFlip: null }, state);
  }
  /* --- 释放 --- */
  const state = { ...prev, signal: raw, pinnedAt: null, flatSeeds: 0, pendingFlip: null, confTotal: total || prev.confTotal };
  return out(raw, { pinnedAt: null, held: false, holdReason: "信号释放·动能持续衰减", pendingFlip: null }, state);
}

/* --- 本地持久化 (页面刷新后恢复计划; 30 分钟内且级别/风险一致才恢复) --- */
const KEY = (coin) => `signal-plan-${coin || "BTCUSDT"}-v2`;
export function savePlan(state, coin) {
  try {
    if (!state || !state.signal || state.signal.dirType === "flat") { localStorage.removeItem(KEY); return; }
    localStorage.setItem(KEY(coin), JSON.stringify({ ...state, savedAt: Date.now() }));
  } catch { /* 隐私模式等场景静默 */ }
}
export function restorePlan(coin, tf, risk, maxAgeMs = 30 * 60 * 1000) {
  try {
    const s = JSON.parse(localStorage.getItem(KEY(coin)) || "null");
    if (!s || s.tf !== tf || s.risk !== risk) return null;
    if (!s.savedAt || Date.now() - s.savedAt > maxAgeMs) return null;
    if (!s.signal || s.signal.dirType === "flat") return null;
    return { tf: s.tf, risk: s.risk, signal: s.signal, pinnedAt: s.pinnedAt || s.savedAt, confTotal: s.confTotal || 0, flatSeeds: 0, pendingFlip: null };
  } catch { return null; }
}
