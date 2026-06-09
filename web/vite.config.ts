import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// 默认 dev server 端口 5173 —— 与后端 CORS 允许的源保持一致。
export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
  },
});
