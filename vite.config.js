import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// base './' 让构建产物用相对路径。dev 代理把 /bitget、/fng 转发到对应来源,
// 规避浏览器跨域。实时盘口由 Bitget WebSocket 直连 (不经此代理)。
export default defineConfig({
  base: "./",
  plugins: [react()],
  server: {
    proxy: {
      "/binancef": { target: "https://fapi.binance.com", changeOrigin: true, rewrite: (p) => p.replace(/^\/binancef/, "") },
      "/bitget": { target: "https://api.bitget.com", changeOrigin: true, secure: true, rewrite: (p) => p.replace(/^\/bitget/, "") },
      "/fng": { target: "https://api.alternative.me", changeOrigin: true, secure: true, rewrite: (p) => p.replace(/^\/fng/, "") },
    },
  },
});
