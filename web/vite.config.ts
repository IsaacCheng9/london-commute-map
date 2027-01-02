import type { Plugin } from "vite";
import { defineConfig } from "vitest/config";

const H3_ES_MODULE_RE =
  /(?:^|[/\\])h3-js[/\\]dist[/\\](?:browser[/\\])?h3-js\.es\.js(?:\?.*)?$/;
const H3_PACKAGE_JS_RE =
  /(?:^|[/\\])node_modules[/\\]h3-js[/\\].*\.[cm]?js(?:\?.*)?$/;

/**
 * Rewrite Emscripten memory constants in h3-js@4.5.0 so each context reserves
 * 256 KB instead of 32 MB (saving about 63.5 MB across the page and router
 * worker). Profiling across 32,431 London hex calls showed about 33 KB used
 * (28 KB static data, under 1 KB stack, 4-12 KB dynamic heap), and h3-js is
 * compiled with ALLOW_MEMORY_GROWTH=1 so larger calls still grow on demand.
 *
 * Each pattern must match once so an h3-js upgrade that alters these
 * declarations fails the build instead of silently reverting to 32 MB.
 */
const H3_HEAP_PATCHES: readonly (readonly [from: string, to: string])[] = [
  // Shrink stack from 5 MB to 64 KB (static top 28416 + 65536 = 93952).
  ["var DYNAMIC_BASE = 5271296,", "var DYNAMIC_BASE = 93952,"],
  // Shrink initial ArrayBuffer from 32 MB to 256 KB.
  [
    'var INITIAL_TOTAL_MEMORY = Module["TOTAL_MEMORY"] || 33554432;',
    'var INITIAL_TOTAL_MEMORY = Module["TOTAL_MEMORY"] || 262144;',
  ],
  // Shrink dynamic growth granularity and floor from 16 MB to 64 KB.
  ["var PAGE_MULTIPLE = 16777216;", "var PAGE_MULTIPLE = 65536;"],
  ["var MIN_TOTAL_MEMORY = 16777216;", "var MIN_TOTAL_MEMORY = 65536;"],
];

/** Patch h3-js's Emscripten memory constants and throw on any upgrade drift. */
export function patchH3Heap(code: string): string {
  let patched = code;
  for (const [from, to] of H3_HEAP_PATCHES) {
    const parts = patched.split(from);
    if (parts.length !== 2) {
      throw new Error(
        `shrinkH3Heap: expected 1 match for "${from}", found ${parts.length - 1}. ` +
          "Check whether an h3-js upgrade changed its Emscripten memory layout.",
      );
    }
    patched = parts.join(to);
  }
  return patched;
}

/** Shrink h3-js's initial Emscripten heap in both the page and worker bundles. */
export function shrinkH3Heap(): Plugin {
  let sawH3Js = false;
  let patched = false;
  return {
    name: "shrink-h3-heap",
    enforce: "pre",
    buildStart() {
      sawH3Js = false;
      patched = false;
    },
    transform(code, id) {
      if (H3_PACKAGE_JS_RE.test(id)) sawH3Js = true;
      if (!H3_ES_MODULE_RE.test(id)) return null;
      const result = { code: patchH3Heap(code), map: null };
      patched = true;
      return result;
    },
    buildEnd(error) {
      if (!error && sawH3Js && !patched) {
        throw new Error(
          "shrinkH3Heap: loaded h3-js JS module(s) during build without matching h3-js.es.js. " +
            "Check whether an h3-js upgrade changed its entry filename.",
        );
      }
    },
  };
}

export default defineConfig({
  base: "./",
  plugins: [shrinkH3Heap()],
  optimizeDeps: {
    // Keep h3-js out of dev pre-bundling so vite dev also runs shrinkH3Heap()
    // on its self-contained browser ESM bundle.
    exclude: ["h3-js"],
  },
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
          if (id.includes("h3-js") || id.includes("pmtiles")) {
            return "geo";
          }
          return undefined;
        },
      },
    },
  },
  worker: {
    format: "es",
    plugins: () => [shrinkH3Heap()],
  },
  test: {
    setupFiles: ["./tests/setup.ts"],
  },
});
