import { describe, expect, it } from "vitest";
import { readStylesCss } from "./readStylesCss";

/** Read a component CSS file relative to web/tests/. */
async function readComponentCss(relativePath: string): Promise<string> {
  const nodePathModule = "node:path";
  const nodeUrlModule = "node:url";
  const { dirname, resolve } = (await import(nodePathModule)) as {
    dirname(path: string): string;
    resolve(...segments: string[]): string;
  };
  const { fileURLToPath } = (await import(nodeUrlModule)) as {
    fileURLToPath(url: string): string;
  };
  return readStylesCss(
    resolve(dirname(fileURLToPath(import.meta.url)), relativePath),
  );
}

/** Extract all declaration bodies matching an exact selector in a stylesheet. */
function findRuleBodies(css: string, selector: string): string[] {
  const stripped = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const bodies: string[] = [];
  for (const match of stripped.matchAll(/([^{}@]+)\{([^{}]*)\}/g)) {
    const normalized = match[1]!.replace(/\s+/g, " ").trim();
    if (normalized === selector) bodies.push(match[2]!.replace(/\s+/g, " ").trim());
  }
  return bodies;
}

describe("hover and focus corner radii inside rounded panels", () => {
  it("matches top-level fold summary corners to the inner card radius when closed and top-only when open", async () => {
    const css = await readStylesCss();
    const fold = findRuleBodies(css, ".fold").join(" ");
    const summary = findRuleBodies(css, ".fold__summary").join(" ");
    const openSummary = findRuleBodies(css, ".fold[open] > .fold__summary").join(" ");

    expect(fold).toContain("--fold-radius: var(--radius-sm);");
    expect(fold).toContain("border-radius: var(--fold-radius);");
    expect(summary).toContain("border-radius: calc(var(--fold-radius) - 1px);");
    expect(openSummary).toContain(
      "border-radius: calc(var(--fold-radius) - 1px) calc(var(--fold-radius) - 1px) 0 0;",
    );
  });

  it("rounds the bottom corners of the last nested fold in a group only while closed", async () => {
    const baseCss = await readStylesCss();
    const areaCss = await readComponentCss("../src/ui/areaDetails/areaDetails.css");

    const nestedSummary = findRuleBodies(
      baseCss,
      ".fold--group > .fold__body > .fold > .fold__summary",
    ).join(" ");
    const lastFold = findRuleBodies(
      baseCss,
      ".fold--group > .fold__body > .fold:last-child",
    ).join(" ");
    const lastClosedSummary = findRuleBodies(
      baseCss,
      ".fold--group > .fold__body > .fold:last-child:not([open]) > .fold__summary",
    ).join(" ");
    const lastOpenSummary = findRuleBodies(
      baseCss,
      ".fold--group > .fold__body > .fold:last-child[open] > .fold__summary",
    ).join(" ");

    expect(nestedSummary).toContain("border-radius: 0;");
    expect(lastFold).toContain(
      "border-radius: 0 0 calc(var(--fold-radius) - 1px) calc(var(--fold-radius) - 1px);",
    );
    expect(lastClosedSummary).toContain(
      "border-radius: 0 0 calc(var(--fold-radius) - 1px) calc(var(--fold-radius) - 1px);",
    );
    expect(lastOpenSummary).toContain("border-radius: 0;");

    // Area details sets the 10px card radius via --fold-radius and must not
    // re-zero border-radius on nested folds, which would clobber :last-child.
    const inspectorFold = findRuleBodies(areaCss, ".inspector-card .fold").join(" ");
    const inspectorNested = findRuleBodies(
      areaCss,
      ".inspector-card .fold--group > .fold__body > .fold",
    ).join(" ");
    expect(inspectorFold).toContain("--fold-radius: 10px;");
    expect(inspectorFold).toContain("border-radius: var(--fold-radius);");
    expect(inspectorNested).not.toContain("border-radius");
  });

  it("rounds backup and other-station fold summaries instead of painting squared edges", async () => {
    const css = await readStylesCss();
    const backupSummary = findRuleBodies(css, ".backup > .fold__summary").join(" ");

    expect(backupSummary).toMatch(/border-radius:\s*[1-9]\d*px;/);
    expect(backupSummary).toMatch(/padding:\s*\d+px\s+\d+px;/);
  });

  it("matches inner hover radii on opening-screen disclosure, inline label menus, and saved searches", async () => {
    const css = await readStylesCss();
    const openingClosed = findRuleBodies(
      css,
      ".opening-screen .opening-screen__more:not([open]) > .opening-screen__more-toggle",
    ).join(" ");
    const openingOpen = findRuleBodies(
      css,
      ".opening-screen .opening-screen__more[open] > .opening-screen__more-toggle",
    ).join(" ");
    const labelMenu = findRuleBodies(css, ".label-menu").join(" ");
    const savedApply = findRuleBodies(css, ".saved-searches-item__apply").join(" ");

    expect(openingClosed).toContain("border-radius: calc(var(--radius-sm) - 1px);");
    expect(openingOpen).toContain(
      "border-radius: calc(var(--radius-sm) - 1px) calc(var(--radius-sm) - 1px) 0 0;",
    );
    expect(labelMenu).toMatch(/border-radius:\s*[1-9]\d*px;/);
    expect(savedApply).toContain("border-radius: calc(var(--radius-sm) - 3px);");
  });

  it("does not clip tooltips or focus rings with overflow: hidden on fold containers", async () => {
    const baseCss = await readStylesCss();
    const areaCss = await readComponentCss("../src/ui/areaDetails/areaDetails.css");
    const combined = `${baseCss}\n${areaCss}`;

    const containers = [
      ".fold",
      ".inspector-card .fold",
      ".fold--group",
      ".fold__body",
      ".fold--group > .fold__body",
      ".fold--group > .fold__body > .fold",
      ".backup",
      ".other-station",
      ".opening-screen__more",
    ];

    for (const selector of containers) {
      const body = findRuleBodies(combined, selector).join(" ");
      expect(body, `${selector} must not clip tooltips/focus rings`).not.toMatch(
        /overflow(?:-[xy])?:\s*(?:hidden|clip)/,
      );
    }
  });
});
