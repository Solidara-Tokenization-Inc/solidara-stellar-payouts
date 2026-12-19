import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// `npm run dev` serves the app on 5173 and forwards /api to the demo server on 8799.
export default defineConfig({
  plugins: [react()],
  define: { global: "globalThis" },
  server: { port: 5173, proxy: { "/api": "http://localhost:8799" } },
  build: { outDir: "dist", sourcemap: false },
});
