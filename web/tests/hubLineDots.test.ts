// @vitest-environment jsdom
import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LAST_SEARCH_STORAGE_KEY } from "../src/state/lastSearch";
import { MODE_TAG_COLOURS } from "../src/ui/areaDetails/lineColour";
import {
  formatHubLinesTitle,
  getHubLines,
  HUB_LINES,
} from "../src/ui/search/hubLines";
import { WorkplaceField } from "../src/ui/search/workplaceField";
import { WorkplaceSearch } from "../src/ui/search/workplaceSearch";
import { hubToPinInput, OFFICE_HUBS } from "../src/worker/types";
import { readStylesCss } from "./readStylesCss";
import { renderElement } from "./renderElement";

vi.mock("../src/map/mapController", () => ({
  CommuteMapController: class {
    constructor() {
      return new Proxy({}, { get: () => () => undefined });
    }
  },
}));

describe("hubLines data", () => {
  it("maps every OFFICE_HUBS entry to canonical MODE_TAG_COLOURS dots", () => {
    const hubIds = OFFICE_HUBS.map((hub) => hub.id);
    expect(Object.keys(HUB_LINES).sort()).toEqual([...hubIds].sort());

    for (const hub of OFFICE_HUBS) {
      const lines = getHubLines(hub.id);
      expect(lines.length).toBeGreaterThanOrEqual(2);
      expect(lines.length).toBeLessThanOrEqual(3);
      for (const dot of lines) {
        expect(dot.name).not.toBe("");
        expect(MODE_TAG_COLOURS[dot.tagClass]).toBe(dot.colour);
      }
      expect(formatHubLinesTitle(hub.name, lines)).toBe(
        `${hub.name}: ${lines.map((dot) => dot.name).join(", ")}`,
      );
    }

    expect(getHubLines("mayfair").map((dot) => dot.name)).toEqual([
      "Central",
      "Victoria",
      "Bakerloo",
    ]);
    expect(getHubLines("unknown_hub")).toEqual([]);
    expect(getHubLines("toString")).toEqual([]);
    expect(getHubLines("constructor")).toEqual([]);
    expect(formatHubLinesTitle("Unknown", [])).toBeUndefined();
  });

  it("preserves print sizing, exact print colours, and active contrast ring in CSS", async () => {
    const hubLinesCss = await readStylesCss("src/ui/search/hubLines.css");
    expect(hubLinesCss).toMatch(/\.hub-chip__dot\s*\{[^}]*min-height:\s*6px/);
    expect(hubLinesCss).toContain("print-color-adjust: exact;");
    expect(hubLinesCss).toContain("forced-color-adjust: none;");
    expect(hubLinesCss).toMatch(
      /\.hub-chip\.is-active\s+\.hub-chip__dot\s*\{[^}]*box-shadow:\s*0 0 0 1px rgba\(255,\s*255,\s*255,/,
    );
  });
});

describe("WorkplaceField hub line dots", () => {
  it("renders aria-hidden line dots while keeping exact button accessible names", () => {
    const onChoose = vi.fn();
    const search = new WorkplaceSearch(onChoose, () => undefined);
    const bankHub = OFFICE_HUBS.find((hub) => hub.id === "bank_monument")!;
    const { root, unmount } = renderElement(
      createElement(WorkplaceField, {
        slot: "A",
        search,
        pin: hubToPinInput(bankHub),
        showsHubs: true,
      }),
    );

    try {
      const chips = [...root.querySelectorAll<HTMLButtonElement>(".hub-chip")];
      expect(chips).toHaveLength(OFFICE_HUBS.length);
      expect(chips.map((chip) => chip.textContent)).toEqual(
        OFFICE_HUBS.map((hub) => hub.shortName),
      );

      for (let i = 0; i < OFFICE_HUBS.length; i += 1) {
        const hub = OFFICE_HUBS[i]!;
        const chip = chips[i]!;
        const expectedLines = getHubLines(hub.id);
        expect(chip.classList.contains("hub-chip--with-lines")).toBe(true);
        expect(chip.getAttribute("title")).toBe(
          formatHubLinesTitle(hub.name, expectedLines),
        );

        const dotGroup = chip.querySelector<HTMLElement>(".hub-chip__dots");
        expect(dotGroup?.getAttribute("aria-hidden")).toBe("true");

        const dots = [...chip.querySelectorAll<HTMLElement>(".hub-chip__dot")];
        expect(dots).toHaveLength(expectedLines.length);
        for (let j = 0; j < dots.length; j += 1) {
          expect(dots[j]!.getAttribute("aria-hidden")).toBe("true");
          expect(dots[j]!.dataset.line).toBe(expectedLines[j]!.name);
          expect(dots[j]!.style.backgroundColor).not.toBe("");
        }
      }

      expect(chips[0]!.classList.contains("is-active")).toBe(true);
      expect(chips[1]!.classList.contains("is-active")).toBe(false);
    } finally {
      unmount();
    }
  });
});

describe("opening screen hub dots and limits summary", () => {
  beforeEach(() => {
    window.localStorage.removeItem(LAST_SEARCH_STORAGE_KEY);
    vi.stubGlobal(
      "Worker",
      class extends EventTarget {
        postMessage(): void {}
      },
    );
    Object.assign(HTMLDialogElement.prototype, {
      showModal(this: HTMLDialogElement) {
        this.open = true;
      },
      close(this: HTMLDialogElement) {
        this.open = false;
        this.dispatchEvent(new Event("close"));
      },
    });
  });

  afterEach(() => {
    window.dispatchEvent(new Event("pagehide"));
    vi.unstubAllGlobals();
    document.body.innerHTML = "";
    window.history.replaceState(null, "", "/");
  });

  it("renders hub line dots and the collapsed optional limits Edit summary cue", async () => {
    vi.resetModules();
    window.history.replaceState(null, "", "/");
    document.body.innerHTML =
      '<main class="app-shell"><div id="map"></div><aside id="control-panel"></aside><aside id="inspector-card"></aside><aside id="shortlist-panel"></aside><aside id="comparison-panel"></aside></main>';
    await import("../src/main");

    const dialog = document.querySelector<HTMLDialogElement>(".opening-screen")!;
    expect(dialog.open).toBe(true);

    const chips = [...dialog.querySelectorAll<HTMLButtonElement>(".hub-chip")];
    expect(chips.map((chip) => chip.textContent)).toEqual(
      OFFICE_HUBS.map((hub) => hub.shortName),
    );
    expect(dialog.querySelectorAll(".hub-chip__dot")).toHaveLength(
      OFFICE_HUBS.reduce((sum, hub) => sum + getHubLines(hub.id).length, 0),
    );

    const more = dialog.querySelector<HTMLDetailsElement>(
      ".opening-screen__more",
    )!;
    expect(more.open).toBe(false);
    expect(
      dialog.querySelector(".opening-screen__more-summary")?.textContent,
    ).toBe("Walk \u00b7 up to 60 min \u00b7 1-bed");
    expect(
      dialog.querySelector(".opening-screen__more-cue")?.getAttribute(
        "aria-hidden",
      ),
    ).toBe("true");
    expect(
      dialog.querySelector(".opening-screen__more-cue-edit")?.textContent,
    ).toBe("Edit");
    expect(
      dialog.querySelector(".opening-screen__more-cue-done")?.textContent,
    ).toBe("Done");

    const openingScreenCss = await readStylesCss("src/ui/openingScreen.css");
    expect(openingScreenCss).toMatch(
      /\.opening-screen__more-cue-done,\s*\.opening-screen__more\[open\]\s+\.opening-screen__more-cue-edit\s*\{[^}]*display:\s*none;/,
    );
    expect(openingScreenCss).toMatch(
      /\.opening-screen__more\[open\]\s+\.opening-screen__more-cue-done\s*\{[^}]*display:\s*inline;/,
    );
    const openCueIdx = openingScreenCss.indexOf(
      ".opening-screen__more[open] .opening-screen__more-cue",
    );
    const hoverCueIdx = openingScreenCss.indexOf(
      ".opening-screen__more-toggle:hover .opening-screen__more-cue",
    );
    expect(openCueIdx).toBeGreaterThan(-1);
    expect(hoverCueIdx).toBeGreaterThan(openCueIdx);
  });
});
