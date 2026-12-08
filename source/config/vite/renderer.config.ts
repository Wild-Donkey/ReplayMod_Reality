import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { fileURLToPath } from "node:url";

export default defineConfig({
  root: fileURLToPath(new URL("../../apps/desktop/src/renderer", import.meta.url)),
  plugins: [react()],
  server: {
    hmr: !(process.env.REPLAYMOD_PERFORMANCE_DEBUG === "1" && process.env.REPLAYMOD_GPU_EXPORT_PROBE),
  },
  optimizeDeps: {
    // The GPU export surface imports MapLibre only on its first mapped frame.
    include: ["maplibre-gl"],
  },
  build: {
    outDir: fileURLToPath(new URL("../../.vite/renderer/main_window", import.meta.url)),
    sourcemap: true,
  },
});
