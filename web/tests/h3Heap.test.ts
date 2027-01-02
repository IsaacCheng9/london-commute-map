import * as unpatchedH3 from "h3-js";
import type { Plugin } from "vite";
import { describe, expect, it } from "vitest";
import viteConfig, { patchH3Heap, shrinkH3Heap } from "../vite.config";

type H3Module = typeof unpatchedH3;
type ProbedH3Module = H3Module & { __heapByteLength: () => number };

/** Read the installed h3-js browser ES bundle from node_modules. */
async function readH3BrowserSource(): Promise<string> {
  const nodeFsModule = "node:fs";
  const nodePathModule = "node:path";
  const nodeUrlModule = "node:url";
  const { readFileSync } = (await import(nodeFsModule)) as {
    readFileSync(path: string, encoding: "utf8"): string;
  };
  const { dirname, resolve } = (await import(nodePathModule)) as {
    dirname(path: string): string;
    resolve(...segments: string[]): string;
  };
  const { fileURLToPath } = (await import(nodeUrlModule)) as {
    fileURLToPath(url: string): string;
  };
  const bundlePath = resolve(
    dirname(fileURLToPath(import.meta.url)),
    "../node_modules/h3-js/dist/browser/h3-js.es.js",
  );
  return readFileSync(bundlePath, "utf8");
}

/** Import transformed ES module source from a temporary file and clean up. */
async function importTempModule<T>(source: string): Promise<T> {
  const nodeFsModule = "node:fs";
  const nodeOsModule = "node:os";
  const nodePathModule = "node:path";
  const nodeUrlModule = "node:url";
  const { mkdtempSync, rmSync, writeFileSync } = (await import(
    nodeFsModule
  )) as {
    mkdtempSync(prefix: string): string;
    rmSync(path: string, options: { recursive: boolean; force: boolean }): void;
    writeFileSync(path: string, data: string, encoding: "utf8"): void;
  };
  const { tmpdir } = (await import(nodeOsModule)) as { tmpdir(): string };
  const { join } = (await import(nodePathModule)) as {
    join(...segments: string[]): string;
  };
  const { pathToFileURL } = (await import(nodeUrlModule)) as {
    pathToFileURL(path: string): URL;
  };

  const dir = mkdtempSync(join(tmpdir(), "h3-heap-test-"));
  const filePath = join(dir, "h3-patched.mjs");
  // Drop the relative sourceMappingURL so Vite does not warn on a missing .map
  // file in the temporary directory.
  const withoutSourceMap = source.replace(/^\/\/# sourceMappingURL=.*$/m, "");
  try {
    writeFileSync(filePath, withoutSourceMap, "utf8");
    return (await import(/* @vite-ignore */ pathToFileURL(filePath).href)) as T;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Run a plugin's transform hook against a module path and source string. */
function runPluginTransform(
  code: string,
  id: string,
  plugin: Plugin = shrinkH3Heap(),
): { code: string; map: null } | null {
  const hook =
    typeof plugin.transform === "function"
      ? plugin.transform
      : plugin.transform?.handler;
  if (!hook) {
    throw new Error("shrinkH3Heap plugin is missing a transform hook.");
  }
  return hook.call({} as never, code, id, {} as never) as {
    code: string;
    map: null;
  } | null;
}

/** Run a plugin's buildEnd hook. */
function runPluginBuildEnd(plugin: Plugin, error?: Error): void {
  const hook =
    typeof plugin.buildEnd === "function"
      ? plugin.buildEnd
      : plugin.buildEnd?.handler;
  if (!hook) {
    throw new Error("shrinkH3Heap plugin is missing a buildEnd hook.");
  }
  hook.call({} as never, error);
}

describe("shrinkH3Heap", () => {
  it("rewrites all four Emscripten heap constants in the installed h3-js bundle", async () => {
    const raw = await readH3BrowserSource();
    const patched = patchH3Heap(raw);

    expect(patched).toContain("var DYNAMIC_BASE = 93952,");
    expect(patched).toContain(
      'var INITIAL_TOTAL_MEMORY = Module["TOTAL_MEMORY"] || 262144;',
    );
    expect(patched).toContain("var PAGE_MULTIPLE = 65536;");
    expect(patched).toContain("var MIN_TOTAL_MEMORY = 65536;");

    expect(patched).not.toMatch(/\b5271296\b/);
    expect(patched).not.toMatch(/\b33554432\b/);
    expect(patched).not.toContain("var PAGE_MULTIPLE = 16777216;");
    expect(patched).not.toContain("var MIN_TOTAL_MEMORY = 16777216;");
  });

  it("matches only h3-js ES modules in the Vite transform hook", async () => {
    const raw = await readH3BrowserSource();

    expect(
      runPluginTransform(raw, "/repo/web/node_modules/h3-js/dist/browser/h3-js.es.js"),
    ).not.toBeNull();
    expect(
      runPluginTransform(raw, "/repo/web/node_modules/h3-js/dist/h3-js.es.js"),
    ).not.toBeNull();
    expect(
      runPluginTransform(
        raw,
        "/repo/web/node_modules/h3-js/dist/browser/h3-js.es.js?v=abc123",
      ),
    ).not.toBeNull();
    expect(
      runPluginTransform(
        raw,
        "C:\\repo\\web\\node_modules\\h3-js\\dist\\browser\\h3-js.es.js",
      ),
    ).not.toBeNull();
    expect(runPluginTransform(raw, "/repo/web/src/main.ts")).toBeNull();
    expect(
      runPluginTransform(raw, "/repo/web/node_modules/h3-js/dist/types.d.ts"),
    ).toBeNull();
  });

  it("wires shrinkH3Heap into main, worker, and dev config and fails on filename drift", async () => {
    const raw = await readH3BrowserSource();

    const mainPlugins = (viteConfig.plugins ?? []).flat() as Plugin[];
    expect(mainPlugins.some((p) => p?.name === "shrink-h3-heap")).toBe(true);
    expect(viteConfig.optimizeDeps?.exclude).toContain("h3-js");

    const workerFactory = viteConfig.worker?.plugins;
    expect(typeof workerFactory).toBe("function");
    const workerPlugins = (workerFactory!() as Plugin[]).flat();
    const workerPlugin = workerPlugins.find((p) => p?.name === "shrink-h3-heap");
    expect(workerPlugin).toBeDefined();
    expect(
      runPluginTransform(
        raw,
        "/repo/web/node_modules/h3-js/dist/browser/h3-js.es.js",
        workerPlugin,
      )?.code,
    ).toContain("262144");
    expect(() => runPluginBuildEnd(workerPlugin!)).not.toThrow();

    // A bundle that never imports h3-js (e.g. hexTileWorker) passes buildEnd.
    const unused = shrinkH3Heap();
    expect(runPluginTransform("export {};", "/repo/web/src/map/hexTileWorker.ts", unused)).toBeNull();
    expect(() => runPluginBuildEnd(unused)).not.toThrow();

    // A bundle that loads an unrecognised h3-js JS entry fails buildEnd loudly.
    const drifted = shrinkH3Heap();
    expect(
      runPluginTransform("export {};", "/repo/web/node_modules/h3-js/dist/h3-js.mjs", drifted),
    ).toBeNull();
    expect(() => runPluginBuildEnd(drifted)).toThrow(/entry filename/);
  });

  it("throws loudly when any expected constant is missing or duplicated", async () => {
    const raw = await readH3BrowserSource();

    const mutations = [
      ["var DYNAMIC_BASE = 5271296,", "var DYNAMIC_BASE = 5271297,"],
      [
        'var INITIAL_TOTAL_MEMORY = Module["TOTAL_MEMORY"] || 33554432;',
        'var INITIAL_TOTAL_MEMORY = Module["TOTAL_MEMORY"] || 67108864;',
      ],
      ["var PAGE_MULTIPLE = 16777216;", "var PAGE_MULTIPLE = 131072;"],
      ["var MIN_TOTAL_MEMORY = 16777216;", "var MIN_TOTAL_MEMORY = 131072;"],
    ] as const;

    for (const [target, replacement] of mutations) {
      const drifted = raw.replace(target, replacement);
      expect(drifted).not.toBe(raw);
      expect(() => patchH3Heap(drifted)).toThrow(target);
    }

    const duplicated = `${raw}\nvar PAGE_MULTIPLE = 16777216;\n`;
    expect(() => patchH3Heap(duplicated)).toThrow("found 2");
  });

  it("matches unpatched h3-js bit-for-bit across all app APIs and grows dynamically", async () => {
    const raw = await readH3BrowserSource();
    const patched = patchH3Heap(raw);
    const patchedH3 = await importTempModule<H3Module>(patched);

    const coords: readonly (readonly [number, number])[] = [
      [51.5074, -0.1278], // Central London
      [51.5308, -0.1238], // King's Cross
      [51.4952, -0.1441], // Victoria
      [51.5054, -0.0235], // Canary Wharf
      [51.4584, -0.2145], // Putney
    ];

    const cells: string[] = [];
    for (const [lat, lng] of coords) {
      for (const res of [7, 8, 9]) {
        const expectedCell = unpatchedH3.latLngToCell(lat, lng, res);
        const actualCell = patchedH3.latLngToCell(lat, lng, res);
        expect(actualCell).toBe(expectedCell);
        if (res === 9) cells.push(actualCell);
      }
    }

    for (const cell of cells) {
      expect(patchedH3.isValidCell(cell)).toBe(unpatchedH3.isValidCell(cell));
      expect(patchedH3.getResolution(cell)).toBe(
        unpatchedH3.getResolution(cell),
      );
      expect(patchedH3.cellToLatLng(cell)).toEqual(
        unpatchedH3.cellToLatLng(cell),
      );
      expect(patchedH3.cellToBoundary(cell)).toEqual(
        unpatchedH3.cellToBoundary(cell),
      );
      expect(patchedH3.cellToBoundary(cell, true)).toEqual(
        unpatchedH3.cellToBoundary(cell, true),
      );
      expect(patchedH3.gridDisk(cell, 3)).toEqual(unpatchedH3.gridDisk(cell, 3));
      expect(patchedH3.gridRingUnsafe(cell, 2)).toEqual(
        unpatchedH3.gridRingUnsafe(cell, 2),
      );
    }

    // Check invalid cells as well as valid ones.
    for (const invalid of ["", "not-a-cell", "000000000000000"]) {
      expect(patchedH3.isValidCell(invalid)).toBe(
        unpatchedH3.isValidCell(invalid),
      );
    }

    // Check greatCircleDistance in both metres and kilometres as used by the app.
    const from = patchedH3.cellToLatLng(cells[0]!);
    const to = patchedH3.cellToLatLng(cells[3]!);
    expect(patchedH3.greatCircleDistance(from, to, "m")).toBe(
      unpatchedH3.greatCircleDistance(from, to, "m"),
    );
    expect(patchedH3.greatCircleDistance(from, to, "km")).toBe(
      unpatchedH3.greatCircleDistance(from, to, "km"),
    );

    // Exercise dynamic heap growth well past the 256 KB initial heap.
    const expectedLargeDisk = unpatchedH3.gridDisk(cells[0]!, 150);
    const actualLargeDisk = patchedH3.gridDisk(cells[0]!, 150);
    expect(actualLargeDisk).toHaveLength(67951);
    expect(actualLargeDisk).toEqual(expectedLargeDisk);
  });

  it("starts with a 256 KB heap and grows from 256 KB on 64 KB boundaries only when needed", async () => {
    const raw = await readH3BrowserSource();
    const probedSource = `${patchH3Heap(raw)}\nexport const __heapByteLength = () => libh3.HEAP8.byteLength;\n`;
    const probedH3 = await importTempModule<ProbedH3Module>(probedSource);

    expect(probedH3.__heapByteLength()).toBe(262144);

    // Normal app-scale calls fit comfortably inside the 256 KB initial heap.
    const cell = probedH3.latLngToCell(51.5074, -0.1278, 9);
    probedH3.cellToLatLng(cell);
    probedH3.cellToBoundary(cell, true);
    probedH3.gridDisk(cell, 2);
    probedH3.gridRingUnsafe(cell, 2);
    expect(probedH3.__heapByteLength()).toBe(262144);

    // A 150-ring disk (about 544 KB output buffer) triggers dynamic heap growth.
    const largeDisk = probedH3.gridDisk(cell, 150);
    expect(largeDisk).toHaveLength(67951);
    const grownBytes = probedH3.__heapByteLength();
    expect(grownBytes).toBeGreaterThan(262144);
    expect(grownBytes % 65536).toBe(0);
    expect(grownBytes).toBeLessThan(4 * 1024 * 1024);
  });
});
