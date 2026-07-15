/* =====================================================================
   ws.js — Bitget v2 公共 WebSocket (主数据源, 毫秒级推送)
   订阅 ticker / books(全深度) / trade, 维护本地盘口快照+增量,
   节流(~180ms)回吐合并状态。心跳为文本 "ping"。断线指数退避重连。
   WS 不依赖时间级别(K线走 REST); 连不上时上层自动退回 REST 轮询。
   ===================================================================== */
const WS_URL = "wss://ws.bitget.com/v2/ws/public";

/* 盘口视图: 近端 150 档保证点差/失衡精度; 远端只收大额档(名义额≥$25万),
   监测范围 = 现价 ± max(5000, 8%) — 让 5000 点外围的超大挂单墙进入订单流引擎。 */
export function buildBookView(bidsMap, asksMap, midHint, opts = {}) {
  const farLvl = opts.farLvl || 250000;
  const bidsAll = [...bidsMap.entries()].sort((a, b) => b[0] - a[0]);
  const asksAll = [...asksMap.entries()].sort((a, b) => a[0] - b[0]);
  const mid = midHint || (bidsAll[0] && asksAll[0] ? (bidsAll[0][0] + asksAll[0][0]) / 2 : 0);
  const range = mid * 0.08;
  const pick = (all, isBid) => {
    const near = all.slice(0, 150);
    const far = all.slice(150).filter(([p, q]) => Math.abs(p - mid) <= range && p * q >= farLvl);
    const seen = new Set(near.map((x) => x[0]));
    return near.concat(far.filter((x) => !seen.has(x[0]))).sort(isBid ? (a, b) => b[0] - a[0] : (a, b) => a[0] - b[0]);
  };
  return { bids: pick(bidsAll, true), asks: pick(asksAll, false), mid };
}

export function createBitgetWS({ symbol = "BTCUSDT", cfg = {}, onState, onStatus, throttleMs = 180, tradeWindowMs = 60000 } = {}) {
  let ws, pingTimer, emitTimer, reconnectTimer, attempts = 0, closed = false, dirty = false;
  const bids = new Map(), asks = new Map();
  let ticker = {}, trades = [];
  const status = (s) => onStatus && onStatus(s);

  function connect() {
    if (closed) return;
    status(attempts ? "reconnecting" : "connecting");
    try { ws = new WebSocket(WS_URL); } catch { return scheduleReconnect(); }
    ws.onopen = () => {
      attempts = 0; status("open");
      const args = [
        { instType: "USDT-FUTURES", channel: "ticker", instId: symbol },
        { instType: "USDT-FUTURES", channel: "books", instId: symbol },
        { instType: "USDT-FUTURES", channel: "trade", instId: symbol },
      ];
      try { ws.send(JSON.stringify({ op: "subscribe", args })); } catch {}
      clearInterval(pingTimer);
      pingTimer = setInterval(() => { try { ws.send("ping"); } catch {} }, 20000);  // Bitget 文本心跳
    };
    ws.onmessage = (ev) => handle(ev.data);
    ws.onerror = () => { try { ws.close(); } catch {} };
    ws.onclose = () => { clearInterval(pingTimer); if (!closed) scheduleReconnect(); };
  }
  function scheduleReconnect() {
    attempts++; status("reconnecting");
    const d = Math.min(15000, 800 * Math.pow(1.6, Math.min(attempts, 8)));
    clearTimeout(reconnectTimer); reconnectTimer = setTimeout(connect, d);
  }
  function applyBook(rows, map) {
    if (!rows) return;
    for (const r of rows) { const price = +r[0], qty = +r[1]; if (qty === 0) map.delete(price); else map.set(price, qty); }
  }
  function handle(raw) {
    if (raw === "pong" || raw === '{"event":"pong"}') return;
    let m; try { m = JSON.parse(raw); } catch { return; }
    if (m.event) return;                                   // 订阅确认 / 错误
    const ch = m.arg && m.arg.channel;
    if (!ch || !m.data) return;
    if (ch.startsWith("books")) {
      const d = m.data[0]; if (!d) return;
      if (m.action === "snapshot") { bids.clear(); asks.clear(); }
      applyBook(d.bids, bids); applyBook(d.asks, asks); dirty = true;
    } else if (ch === "ticker") {
      const d = Array.isArray(m.data) ? m.data[0] : m.data;
      if (d) { ticker = { ...ticker, ...d }; dirty = true; }
    } else if (ch === "trade") {
      const now = Date.now();
      for (const t of m.data) {
        const obj = Array.isArray(t) ? { ts: +t[0], size: +t[2], side: t[3] } : { ts: +t.ts, size: +t.size, side: t.side };
        trades.push({ t: obj.ts || now, side: (obj.side || "").toLowerCase(), size: obj.size || 0 });
      }
      const cut = now - tradeWindowMs;
      while (trades.length && trades[0].t < cut) trades.shift();
      if (trades.length > 800) trades.splice(0, trades.length - 800);
      dirty = true;
    }
    scheduleEmit();
  }
  function scheduleEmit() {
    if (emitTimer) return;
    emitTimer = setTimeout(() => { emitTimer = null; if (dirty) { dirty = false; emit(); } }, throttleMs);
  }
  function emit() {
    const view = buildBookView(bids, asks, +ticker.lastPr || 0, cfg);
    const bidsArr = view.bids, asksArr = view.asks;
    let tb = 0, ts = 0;
    for (const t of trades) { if (t.side === "buy") tb += t.size; else if (t.side === "sell") ts += t.size; }
    const t = ticker;
    const lastP = +t.lastPr || 0, open24h = +t.open24h || 0;
    const change = open24h > 0 ? (lastP - open24h) / open24h : (+t.change24h || 0);
    const mid = bidsArr[0] && asksArr[0] ? (bidsArr[0][0] + asksArr[0][0]) / 2 : lastP;
    onState && onState({
      price: lastP || mid || 0,
      bid: +t.bidPr || (bidsArr[0] && bidsArr[0][0]) || 0,
      ask: +t.askPr || (asksArr[0] && asksArr[0][0]) || 0,
      change24h: change, high24h: +t.high24h || 0, low24h: +t.low24h || 0,
      vol: +t.baseVolume || 0, volVal: +t.quoteVolume || 0, oi: +t.holdingAmount || 0,
      funding: (t.fundingRate !== undefined && t.fundingRate !== "") ? { rate: +t.fundingRate, nextTime: +t.nextFundingTime || 0 } : null,
      book: { bids: bidsArr, asks: asksArr },
      taker: tb + ts > 0 ? { buy: tb, sell: ts } : null,
    });
  }
  connect();
  return {
    close() {
      closed = true;
      clearInterval(pingTimer); clearTimeout(reconnectTimer); clearTimeout(emitTimer);
      try { ws && ws.close(); } catch {}
      status("closed");
    },
  };
}
