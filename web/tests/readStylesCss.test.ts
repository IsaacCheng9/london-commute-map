import { expect, it } from "vitest";
import { readStylesCss } from "./readStylesCss";

async function withTempCssDir(
  files: Record<string, string>,
  run: (dir: string, join: (...parts: string[]) => string) => Promise<void>,
): Promise<void> {
  const nodeFsModule = "node:fs";
  const nodeOsModule = "node:os";
  const nodePathModule = "node:path";
  const { mkdirSync, mkdtempSync, rmSync, writeFileSync } = (await import(
    nodeFsModule
  )) as {
    mkdirSync(path: string, options: { recursive: boolean }): void;
    mkdtempSync(prefix: string): string;
    rmSync(path: string, options: { recursive: boolean; force: boolean }): void;
    writeFileSync(path: string, content: string, encoding: "utf8"): void;
  };
  const { tmpdir } = (await import(nodeOsModule)) as { tmpdir(): string };
  const { dirname, join } = (await import(nodePathModule)) as {
    dirname(path: string): string;
    join(...segments: string[]): string;
  };

  const dir = mkdtempSync(join(tmpdir(), "read-styles-css-"));
  try {
    for (const [relativePath, content] of Object.entries(files)) {
      const target = join(dir, relativePath);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, content, "utf8");
    }
    await run(dir, join);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

it("expands all local @import directives in styles.css in source order", async () => {
  const css = await readStylesCss();
  expect(css).not.toMatch(/@import\s+(?:url\(\s*)?["']\.\/?/);
  const tokensIndex = css.indexOf(":root {");
  const controlPanelIndex = css.indexOf(".control-panel {");
  const printIndex = css.indexOf("@media print {");
  expect(tokensIndex).toBeGreaterThanOrEqual(0);
  expect(controlPanelIndex).toBeGreaterThan(tokensIndex);
  expect(printIndex).toBeGreaterThan(controlPanelIndex);
});

it("recursively inlines nested imports in declaration order and ignores commented imports", async () => {
  await withTempCssDir(
    {
      "entry.css": [
        '/* @import "./missing.css"; */',
        '@import "./a.css";',
        '@import "./sub/b.css";',
        "",
      ].join("\n"),
      "a.css": ".a { color: red; }\n",
      "sub/b.css": '@import "./c.css";\n.b { color: blue; }\n',
      "sub/c.css": ".c { color: green; }\n",
    },
    async (dir, join) => {
      const css = await readStylesCss(join(dir, "entry.css"));
      expect(css).toBe(
        [
          '/* @import "./missing.css"; */',
          ".a { color: red; }",
          ".c { color: green; }",
          ".b { color: blue; }",
          "",
        ].join("\n"),
      );
    },
  );
});

it("throws a clear error when an imported file is missing", async () => {
  await withTempCssDir(
    {
      "entry.css": '@import "./doesNotExist.css";\n',
    },
    async (dir, join) => {
      await expect(readStylesCss(join(dir, "entry.css"))).rejects.toThrow(
        /Missing CSS file.*doesNotExist\.css.*imported from.*entry\.css/,
      );
    },
  );
});

it("throws a clear error on circular @import chains", async () => {
  await withTempCssDir(
    {
      "a.css": '@import "./b.css";\n',
      "b.css": '@import "./a.css";\n',
    },
    async (dir, join) => {
      await expect(readStylesCss(join(dir, "a.css"))).rejects.toThrow(
        /Circular CSS @import detected/,
      );
    },
  );
});
