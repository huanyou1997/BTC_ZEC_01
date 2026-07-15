/* =====================================================================
   sentiment.js — 加密恐惧贪婪指数 (Fear & Greed Index)
   来源 alternative.me, 经 /fng 反向代理。每日更新一次。失败静默降级。
   ===================================================================== */
export async function fetchFearGreed() {
  try {
    const res = await fetch("/fng/fng/?limit=1", { headers: { Accept: "application/json" } });
    if (!res.ok) return null;
    const j = await res.json();
    const d = j.data && j.data[0];
    if (!d) return null;
    const value = +d.value;
    return isFinite(value) ? { value, classification: d.value_classification || "" } : null;
  } catch { return null; }
}
