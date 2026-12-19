import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// `npm run dev` serves the app on 5173 and forwards /api to the demo server on 8799.
export default defineConfig({
  plugins: [react()],
  define: { global: "globalThis" },
  // changeOrigin stays false: the demo server checks that Host and Origin match.
  server: { port: 5173, proxy: { "/api": { target: "http://127.0.0.1:8799", changeOrigin: false } } },
  build: { outDir: "dist", sourcemap: false },
});
