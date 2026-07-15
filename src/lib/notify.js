/* =====================================================================
   notify.js — 本地通知引擎
   diffNotifications(prevSignal, data, price) 比较信号与实时价, 产出需要
   触发的通知事件 (方向变化 / 进入入场区 / 触及止损止盈 / 转观望)。
   去重由调用方用 firedKeys 集合处理; key 含信号实例标识, 换信号即换 key。
   fire() 优先用 Service Worker 弹通知 (后台可见), 否则用 Notification。
   纯逻辑部分 (diffNotifications) 可单测。
   ===================================================================== */

const f = (n) => (typeof n === "number" && isFinite(n) ? Math.round(n).toLocaleString("en-US") : "—");

export function supported() {
  return typeof window !== "undefined" && "Notification" in window;
}
export function requestPermission() {
  if (!supported()) return Promise.resolve("denied");
  return Notification.requestPermission();
}

export function diffNotifications(prevSignal, data, price, coin = "BTC") {
  const out = [];
  const s = data.signal;
  if (!s) return out;
  const sid = `${s.dirType}:${s.entryLow}:${s.sl}`;      // 信号实例标识
  const inRange = s.dirType !== "flat" && typeof price === "number" &&
    price >= Math.min(s.entryLow, s.entryHigh) && price <= Math.max(s.entryLow, s.entryHigh);

  // 1) 方向/状态变化
  if (!prev || prev.dirType !== s.dirType || `${prev.dirType}:${prev.entryLow}:${prev.sl}` !== sid) {
    if (s.dirType === "flat") {
      out.push({ key: `flat:${data.regime}`, title: `⏸ ${coin} 转为观望`, body: `${data.regime} · 等待区间边缘或趋势回踩触发` });
    } else {
      const ic = s.dirType === "short" ? "🔻" : "🔺";
      out.push({
        key: `new:${sid}`,
        title: `${ic} 新信号: ${s.dir} ${coin} (${s.timeframe})`,
        body: `入场 ${f(s.entryLow)}–${f(s.entryHigh)} · 止损 ${f(s.sl)} · 止盈 ${f(s.tp1)} · 信心 ${"★".repeat(s.confidence)} · R/R 1:${s.rr1}`,
      });
    }
  }

  if (s.dirType === "flat") return out;

  // 2) 价格进入入场区
  if (inRange) {
    out.push({ key: `enter:${sid}`, title: "🎯 已进入入场区", body: `现价 ${f(price)} 位于 ${s.dir} 区间 ${f(s.entryLow)}–${f(s.entryHigh)}, 可按计划挂单` });
  }
  // 3) 触及止损 / 止盈
  if (s.dirType === "short") {
    if (price >= s.sl) out.push({ key: `sl:${sid}`, title: "💔 触及止损", body: `现价 ${f(price)} ≥ 止损 ${f(s.sl)}, 做空逻辑失效` });
    if (price <= s.tp1) out.push({ key: `tp1:${sid}`, title: "✅ 止盈1 达成", body: `现价 ${f(price)} ≤ ${f(s.tp1)} (1:${s.rr1})` });
    if (price <= s.tp2) out.push({ key: `tp2:${sid}`, title: "🏁 止盈2 达成", body: `现价 ${f(price)} ≤ ${f(s.tp2)} (1:${s.rr2})` });
  } else {
    if (price <= s.sl) out.push({ key: `sl:${sid}`, title: "💔 触及止损", body: `现价 ${f(price)} ≤ 止损 ${f(s.sl)}, 做多逻辑失效` });
    if (price >= s.tp1) out.push({ key: `tp1:${sid}`, title: "✅ 止盈1 达成", body: `现价 ${f(price)} ≥ ${f(s.tp1)} (1:${s.rr1})` });
    if (price >= s.tp2) out.push({ key: `tp2:${sid}`, title: "🏁 止盈2 达成", body: `现价 ${f(price)} ≥ ${f(s.tp2)} (1:${s.rr2})` });
  }
  return out;
}

export async function fire(ev) {
  if (!supported() || Notification.permission !== "granted") return;
  const opts = { body: ev.body, icon: "icon-192.png", badge: "icon-192.png", tag: ev.key, renotify: false };
  try {
    const reg = navigator.serviceWorker && (await navigator.serviceWorker.getRegistration());
    if (reg && reg.showNotification) { await reg.showNotification(ev.title, opts); return; }
  } catch { /* 退回 */ }
  try { new Notification(ev.title, opts); } catch {}
}
