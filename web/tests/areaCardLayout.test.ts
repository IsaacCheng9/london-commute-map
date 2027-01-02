// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { NAME_LOADING } from "../src/ui/areaName";
import type { HexExplanation, ResolvedPin, RouteLeg } from "../src/worker/types";
import { TestCard } from "./areaCard";
import { createPanel, makeViewState } from "./topAreasPanel";

const PIN_A: ResolvedPin = {
  lat: 51.53,
  lng: -0.12,
  label: "King's Cross",
  snappedStationId: "kings_cross",
  snappedStationName: "King's Cross",
  snapWalkMins: 0,
};

const PIN_B: ResolvedPin = {
  lat: 51.505,
  lng: -0.018,
  label: "Canary Wharf",
  snappedStationId: "canary_wharf",
  snappedStationName: "Canary Wharf",
  snapWalkMins: 0,
};

const LEG: RouteLeg = {
  routeName: "Victoria line",
  mode: "tube",
  fromStop: "Tottenham Hale",
  toStop: "King's Cross St Pancras",
  viaStops: [],
  durationMins: 14,
  cancelRatePct: 1,
  p90DelayMins: 4,
};

const AREA: HexExplanation = {
  h3Index: "89194ad1683ffff",
  bestStationName: "Tottenham Hale",
  walkMins: 2,
  pinAWalkMins: 2,
  scheduledMins: 16,
  p50Mins: 17,
  p90Mins: 20,
  medianRentGbp: 1750,
  medianRent1BedGbp: 1440,
  medianPriceKGbp: 460,
  neighbourhood: { councilTaxBandDGbp: 2174 },
  legs: [LEG],
  degradationDriver: "",
  reliabilityNotice: "",
};

async function readComponentCss(relativePath: string): Promise<string> {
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
  return readFileSync(
    resolve(dirname(fileURLToPath(import.meta.url)), relativePath),
    "utf8",
  );
}

afterEach(() => {
  document.body.innerHTML = "";
});

describe("Area Details calm layout", () => {
  it("places Set as home in the footer row instead of the header actions and restores focus", () => {
    const root = document.createElement("aside");
    root.id = "inspector-card";
    document.body.append(root);
    let card!: TestCard;
    const onSetHome = vi.fn((_h3Index: string, label: string) => {
      card.setHome({
        home: { lat: 51.58, lng: -0.06, label, housingGbp: null },
        homeDetails: AREA,
      });
    });
    card = new TestCard(root, () => {}, () => {}, undefined, { onSetHome });
    card.render(AREA, "p90", "morning", PIN_A, null, "wasm");

    expect(root.querySelector(".inspector-card__header .home-link--set")).toBeNull();
    const setHome = root.querySelector<HTMLButtonElement>(
      ".inspector-card__footer-actions .home-link--set",
    );
    expect(setHome).not.toBeNull();
    expect(setHome!.textContent).toBe("Set as home");
    expect(setHome!.title).toBe(
      "Compare other areas with this one. Kept only in this browser.",
    );
    // FlatsHere keeps only flat actions so existing flat assertions stay exact.
    expect(root.querySelector(".flats-here")!.textContent).toBe("Save a flat here");
    // Benchmark hook selectors stay intact.
    expect(root.getAttribute("aria-busy")).toBe("false");
    expect(root.querySelector('[data-section="journey"]')).not.toBeNull();

    // Respect visibility guards for loading and unresolved area names.
    card.render({ ...AREA, loading: true }, "p90", "morning", PIN_A, null, "wasm");
    expect(root.querySelector(".home-link--set")).toBeNull();
    expect(root.getAttribute("aria-busy")).toBe("true");

    card.render(AREA, "p90", "morning", PIN_A, null, "wasm");
    card.change({ areaName: NAME_LOADING });
    expect(root.querySelector(".home-link--set")).toBeNull();

    card.change({ areaName: "Tottenham Hale" });
    const button = root.querySelector<HTMLButtonElement>(".home-link--set")!;
    button.focus();
    button.click();
    expect(onSetHome).toHaveBeenCalledWith(AREA.h3Index, "Tottenham Hale");
    expect(root.querySelector(".home-link--set")).toBeNull();
    expect(document.activeElement).toBe(
      root.querySelector(".home-line > .home-link"),
    );

    card.dispose();
  });

  it("renders a crisp Travel tile label and places TravelMenus in a dedicated assumptions bar", () => {
    const root = document.createElement("aside");
    document.body.append(root);
    const onTravelChange = vi.fn();
    const card = new TestCard(root, () => {}, () => {}, undefined, {
      onTravelChange,
    });
    card.render(AREA, "p90", "morning", PIN_A, null, "wasm");

    const travelTile = root.querySelector(".tax-metric--travel")!;
    expect(travelTile.querySelector(".tax-metric__label")!.textContent).toBe(
      "Travel (Adult)",
    );
    expect(travelTile.querySelector("select")).toBeNull();

    const costBody = root.querySelector('[data-section="cost"] > .fold__body')!;
    const taxGrid = costBody.querySelector(".inspector-tax")!;
    const assumptions = costBody.querySelector(".cost-assumptions")!;
    expect(taxGrid.nextElementSibling).toBe(assumptions);

    const daysSelect = assumptions.querySelector<HTMLSelectElement>(
      'select[aria-label="Days in the office"]',
    )!;
    const railcardSelect = assumptions.querySelector<HTMLSelectElement>(
      'select[aria-label="Railcard"]',
    )!;
    expect(daysSelect.value).toBe("5");
    expect(railcardSelect.value).toBe("none");

    daysSelect.value = "3";
    daysSelect.dispatchEvent(new Event("change", { bubbles: true }));
    expect(onTravelChange).toHaveBeenCalledWith({ officeDays: 3 });

    railcardSelect.value = "anytime";
    railcardSelect.dispatchEvent(new Event("change", { bubbles: true }));
    expect(onTravelChange).toHaveBeenCalledWith({ railcard: "anytime" });

    // Two-workplace label stays clean without inline menus.
    card.render(
      { ...AREA, pinBLegs: [LEG], pinBWalkMins: 2 },
      "p90",
      "morning",
      PIN_A,
      PIN_B,
      "wasm",
    );
    expect(
      root.querySelector(".tax-metric--travel .tax-metric__label")!.textContent,
    ).toBe("Travel to Both Workplaces (Adult)");

    card.dispose();
  });

  it("tones down info icons at rest in areaDetails.css without editing styles.css", async () => {
    const css = await readComponentCss("../src/ui/areaDetails/areaDetails.css");
    expect(css).toMatch(/\.inspector-card \.figure-info:not\(\[hidden\]\)\s*\{[^}]*opacity:\s*0\.7;/);
    expect(css).toMatch(/\.inspector-card \.figure-info:hover,[^}]*opacity:\s*1;/);
    expect(css).toMatch(/\.inspector-card__footer-actions \.home-link--set\s*\{[^}]*grid-area:\s*auto;/);
    expect(css).toMatch(
      /@media \(max-width: 768px\), \(hover: none\) and \(pointer: coarse\)\s*\{[\s\S]*?\.inspector-card \.fold__info\.figure-info\s*\{[^}]*top:\s*9px;/,
    );
    expect(css).toMatch(
      /\.inspector-card--old \.inspector-card__footer-actions \.home-link--set\s*\{[^}]*opacity:\s*1;/,
    );
    expect(css).toMatch(
      /@media screen and \(min-width: 1600px\)\s*\{[\s\S]*?\.expanded-panel[\s\S]*?\.inspector-card__column:last-child[\s\S]*?> \.inspector-card__footer-actions\s*\{[^}]*grid-column:\s*1;/,
    );
  });
});

describe("Top Areas calm drawer", () => {
  it("omits disabled export buttons in demo mode and keeps only the subtle caption", () => {
    const host = document.createElement("aside");
    document.body.append(host);
    const panel = createPanel(host);

    panel.update(makeViewState({ engineSource: "demo" }));
    panel.expand();

    const footer = host.querySelector(".shortlist-drawer__footer")!;
    expect(footer.classList.contains("shortlist-drawer__footer--note")).toBe(true);
    expect(footer.textContent).toBe("Made-up figures can't be exported");
    expect(footer.querySelectorAll("[data-shortlist-export]")).toHaveLength(0);

    // Real data keeps both export buttons intact.
    panel.update(makeViewState({ engineSource: "wasm" }));
    const realFooter = host.querySelector(".shortlist-drawer__footer")!;
    expect(realFooter.classList.contains("shortlist-drawer__footer--note")).toBe(false);
    expect(realFooter.querySelectorAll("[data-shortlist-export]")).toHaveLength(2);

    panel.dispose();
  });

  it("removes shortlist-panel--expanded before restoring focus to the toggle on close and Escape", async () => {
    const host = document.createElement("aside");
    document.body.append(host);
    const panel = createPanel(host);
    panel.update(makeViewState({ engineSource: "wasm" }));

    const toggle = host.querySelector<HTMLButtonElement>(".shortlist-toggle")!;
    panel.expand();
    expect(host.classList.contains("shortlist-panel--expanded")).toBe(true);

    // Closing via the close button clears the expanded class before focusing the toggle.
    const closeBtn = host.querySelector<HTMLButtonElement>(
      ".shortlist-drawer__close",
    )!;
    let expandedWhenFocused: boolean | undefined;
    toggle.addEventListener("focus", () => {
      expandedWhenFocused = host.classList.contains("shortlist-panel--expanded");
    });
    closeBtn.focus();
    closeBtn.click();
    expect(expandedWhenFocused).toBe(false);
    expect(document.activeElement).toBe(toggle);

    // Closing via Escape does the same.
    panel.expand();
    expandedWhenFocused = undefined;
    closeBtn.focus();
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    expect(expandedWhenFocused).toBe(false);
    expect(document.activeElement).toBe(toggle);

    const css = await readComponentCss("../src/ui/topAreas/topAreas.css");
    expect(css).toMatch(/\.shortlist-panel--expanded \.shortlist-toggle\s*\{\s*display:\s*none;/);
    expect(css).toMatch(
      /\.app-shell--has-comparison[\s\S]*?\.shortlist-panel--expanded:not\(\.expanded-panel\)[\s\S]*?> \.shortlist-drawer\s*\{[^}]*margin-bottom:\s*42px;/,
    );
    expect(css).toMatch(/\.shortlist-drawer \.shortlist-list\s*\{/);
    expect(css).toMatch(/\.shortlist-drawer \.shortlist-row\s*\{/);
    expect(css).not.toMatch(/^\s*\.shortlist-(?:list|row|item)\b/m);
    // Touch tablets keep the floating Compare pill, so never drop the clearance
    // for pointer type alone.
    expect(css).not.toMatch(/@media \(hover: none\) and \(pointer: coarse\)/);

    panel.dispose();
  });

  it("moves focus from the toggle to the drawer close button on open and restores it on Escape", () => {
    const host = document.createElement("aside");
    document.body.append(host);
    const panel = createPanel(host);
    panel.update(makeViewState({ engineSource: "wasm" }));

    const toggle = host.querySelector<HTMLButtonElement>(".shortlist-toggle")!;
    const closeBtn = host.querySelector<HTMLButtonElement>(
      ".shortlist-drawer__close",
    )!;

    toggle.focus();
    expect(document.activeElement).toBe(toggle);
    toggle.click();
    expect(document.activeElement).toBe(closeBtn);

    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    expect(panel.isExpanded()).toBe(false);
    expect(document.activeElement).toBe(toggle);

    // Programmatic expand when another control holds focus does not hijack it.
    const outside = document.createElement("button");
    document.body.append(outside);
    outside.focus();
    panel.expand();
    expect(document.activeElement).toBe(outside);

    panel.dispose();
  });
});
