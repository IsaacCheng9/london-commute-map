import { defineConfig } from "vitest/config";

export default defineConfig({
  base: "./",
  build: {
    target: "es2022",
    sourcemap: true,
    chunkSizeWarningLimit: 1100,
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes("maplibre-gl")) {
            return "maplibre";
          }
          if (id.includes("pmtiles")) {
            return "geo";
          }
          return undefined;
        },
      },
    },
  },
  worker: {
    format: "es",
  },
  test: {
    pool: "threads",
    setupFiles: ["./tests/setup.ts"],
  },
});
