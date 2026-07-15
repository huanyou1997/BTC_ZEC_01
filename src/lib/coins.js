/* ============================================================
   币种配置中心 — 新增币种只需在此加一行
   dec: 价格小数位;  wallFloor: 订单流"超大额"绝对下限($)
   megaWall: 巨墙级别(参与⑥条件/止盈封顶, $)
   farLvl: 盘口远端档纳入门槛($);  binance: 币安合约符号
   ============================================================ */
export const COINS = {
  BTCUSDT: { id: "BTCUSDT", base: "BTC", label: "BTC", dec: 0, wallFloor: 1e6,  megaWall: 2e6, farLvl: 2.5e5, binance: "BTCUSDT" },
  ZECUSDT: { id: "ZECUSDT", base: "ZEC", label: "ZEC", dec: 2, wallFloor: 8e4,  megaWall: 2e5, farLvl: 2e4,  binance: "ZECUSDT" },
};
export const DEFAULT_COIN = "BTCUSDT";
export const coinCfg = (id) => COINS[id] || COINS[DEFAULT_COIN];
