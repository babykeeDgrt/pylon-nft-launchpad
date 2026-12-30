import { svelte } from "@sveltejs/vite-plugin-svelte";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [svelte()],
  optimizeDeps: {
    // Keep parano1d-prover-wasm out of esbuild pre-bundling so its internal
    // new URL("./worker-entry.js", import.meta.url) and WASM asset URLs stay intact.
    exclude: ["parano1d-prover-wasm"],
  },
  worker: {
    format: "es",
  },
  build: {
    target: "es2022",
  },
  server: {
    port: 5173,
    proxy: {
      "/api": {
        target: "http://127.0.0.1:3001",
        changeOrigin: false,
      },
    },
  },
});
