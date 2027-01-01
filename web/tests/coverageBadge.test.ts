// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { describeCoverageGap } from "../src/ui/coverageBadge";
import { createMapNotices } from "../src/ui/mapNotices";
import type { EngineSource } from "../src/worker/types";

describe("describeCoverageGap", () => {
  it("returns null in demo mode even when snapshotModes is partial", () => {
    expect(describeCoverageGap("demo", ["Tube", "DLR"])).toBeNull();
  });

  it("returns null when snapshotModes is missing, empty, or whitespace-only", () => {
    expect(describeCoverageGap("wasm")).toBeNull();
    expect(describeCoverageGap("wasm", [])).toBeNull();
    expect(describeCoverageGap("wasm", ["   ", ""])).toBeNull();
  });

  it("returns null when all five expected London modes are present", () => {
    expect(
      describeCoverageGap("wasm", [
        "Tube",
        "DLR",
        "Overground",
        "Elizabeth line",
        "National Rail",
      ]),
    ).toBeNull();
  });

  it("matches mode aliases case-insensitively", () => {
    expect(
      describeCoverageGap("wasm", [
        "london underground",
        "DLR",
        "London Overground",
        "elizabeth",
        "national_rail",
      ]),
    ).toBeNull();
  });

  it("describes the Tube and DLR gap in plain English", () => {
    expect(describeCoverageGap("wasm", ["Tube", "DLR"])).toEqual({
      label: "Tube & DLR only",
      detail:
        "Overground, Elizabeth line and National Rail aren't loaded yet, so areas beyond walking distance of a Tube or DLR station appear blank.",
    });
  });

  it("formats three-mode and four-mode partial coverage cleanly", () => {
    expect(
      describeCoverageGap("wasm", ["Tube", "DLR", "London Overground"]),
    ).toEqual({
      label: "Tube, DLR & Overground only",
      detail:
        "Elizabeth line and National Rail aren't loaded yet, so areas beyond walking distance of a Tube, DLR or Overground station appear blank.",
    });

    expect(
      describeCoverageGap("wasm", ["Tube", "DLR", "Overground", "Elizabeth"]),
    ).toEqual({
      label: "Tube, DLR, Overground & Elizabeth line only",
      detail:
        "National Rail isn't loaded yet, so areas beyond walking distance of a Tube, DLR, Overground or Elizabeth line station appear blank.",
    });
  });

  it("handles single-mode wording and deduplicates repeated aliases", () => {
    expect(describeCoverageGap("wasm", ["Overground"])).toEqual({
      label: "Overground only",
      detail:
        "Tube, DLR, Elizabeth line and National Rail aren't loaded yet, so areas beyond walking distance of an Overground station appear blank.",
    });

    expect(
      describeCoverageGap("wasm", [
        "Tube",
        "tube",
        "London Underground",
        "dlr",
      ]),
    ).toEqual({
      label: "Tube & DLR only",
      detail:
        "Overground, Elizabeth line and National Rail aren't loaded yet, so areas beyond walking distance of a Tube or DLR station appear blank.",
    });
  });

  it("retains and deduplicates unexpected extra modes in partial coverage copy", () => {
    expect(describeCoverageGap("wasm", ["Tube", "Tram", "tram"])).toEqual({
      label: "Tube & Tram only",
      detail:
        "DLR, Overground, Elizabeth line and National Rail aren't loaded yet, so areas beyond walking distance of a Tube or Tram station appear blank.",
    });
  });

  it("maps Bus aliases canonically when present without flagging rail-only snapshots", () => {
    expect(
      describeCoverageGap("wasm", [
        "Tube",
        "DLR",
        "Overground",
        "Elizabeth line",
        "National Rail",
        "Bus",
      ]),
    ).toBeNull();

    expect(
      describeCoverageGap("wasm", ["Tube", "DLR", "tfl_bus", "London Buses"]),
    ).toEqual({
      label: "Tube, DLR & Bus only",
      detail:
        "Overground, Elizabeth line and National Rail aren't loaded yet, so areas beyond walking distance of a Tube, DLR or Bus station appear blank.",
    });
  });
});

describe("CoverageBadge", () => {
  type Badge = ReturnType<typeof createBadge>;
  const badges: Badge[] = [];

  function createBadge(host: HTMLElement, onOpen = vi.fn()) {
    const notices = createMapNotices(host, { onOpen, onRefresh: vi.fn() });
    return {
      closePopover: notices.close,
      dispose: notices.dispose,
      update(
        engineSource: EngineSource,
        snapshotModes?: readonly string[],
        suppressed = false,
      ): void {
        notices.update({
          notices: [],
          news: [],
          gap: suppressed
            ? null
            : describeCoverageGap(engineSource, snapshotModes),
          status: null,
          isStatusHidden: suppressed,
        });
      },
    };
  }

  function mountBadge(): {
    host: HTMLDivElement;
    badge: Badge;
    root: HTMLDivElement;
    toggleBtn: HTMLButtonElement;
    dismissBtn: HTMLButtonElement;
    popover: HTMLDivElement;
  } {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const badge = createBadge(host);
    badges.push(badge);
    const root = host.querySelector<HTMLDivElement>(".coverage-badge")!;
    const toggleBtn = host.querySelector<HTMLButtonElement>(
      ".coverage-badge__toggle",
    )!;
    const dismissBtn = host.querySelector<HTMLButtonElement>(
      ".coverage-badge__dismiss",
    )!;
    const popover = host.querySelector<HTMLDivElement>(
      ".coverage-badge__popover",
    )!;
    return { host, badge, root, toggleBtn, dismissBtn, popover };
  }

  afterEach(() => {
    while (badges.length > 0) {
      badges.pop()!.dispose();
    }
    document.body.innerHTML = "";
    vi.restoreAllMocks();
  });

  it("shows only for partial WASM snapshots and hides for demo or complete snapshots", () => {
    const { badge, root, toggleBtn, popover } = mountBadge();

    expect(root.hidden).toBe(true);
    expect(toggleBtn.getAttribute("aria-expanded")).toBe("false");
    expect(toggleBtn.getAttribute("aria-controls")).toBe(popover.id);
    expect(popover.id.length).toBeGreaterThan(0);

    badge.update("demo", ["Tube", "DLR"]);
    expect(root.hidden).toBe(true);

    badge.update("wasm", ["Tube", "DLR"]);
    expect(root.hidden).toBe(false);
    expect(root.querySelector(".coverage-badge__label")?.textContent).toBe(
      "Tube & DLR only",
    );
    expect(popover.textContent).toContain(
      "Overground, Elizabeth line and National Rail aren't loaded yet",
    );

    badge.update("wasm", [
      "Tube",
      "DLR",
      "Overground",
      "Elizabeth line",
      "National Rail",
    ]);
    expect(root.hidden).toBe(true);
  });

  it("toggles the popover and closes it on outside click without closing on inside click", () => {
    const { badge, toggleBtn, popover } = mountBadge();
    badge.update("wasm", ["Tube", "DLR"]);

    expect(popover.hidden).toBe(true);
    toggleBtn.click();
    expect(popover.hidden).toBe(false);
    expect(toggleBtn.getAttribute("aria-expanded")).toBe("true");

    // Clicking inside the popover keeps it open.
    popover.click();
    expect(popover.hidden).toBe(false);

    // Clicking outside closes it.
    document.body.click();
    expect(popover.hidden).toBe(true);
    expect(toggleBtn.getAttribute("aria-expanded")).toBe("false");

    // Clicking toggle opens then closes cleanly.
    toggleBtn.click();
    expect(popover.hidden).toBe(false);
    toggleBtn.click();
    expect(popover.hidden).toBe(true);
  });

  it("closes the popover on Escape without letting Escape propagate to window map handlers", () => {
    const windowEscape = vi.fn();
    window.addEventListener("keydown", windowEscape);

    try {
      const { badge, toggleBtn, popover } = mountBadge();
      badge.update("wasm", ["Tube", "DLR"]);

      toggleBtn.focus();
      toggleBtn.click();
      expect(popover.hidden).toBe(false);

      toggleBtn.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Escape",
          bubbles: true,
          cancelable: true,
        }),
      );

      expect(popover.hidden).toBe(true);
      expect(toggleBtn.getAttribute("aria-expanded")).toBe("false");
      expect(document.activeElement).toBe(toggleBtn);
      expect(windowEscape).not.toHaveBeenCalled();

      // Once the popover is closed, Escape reaches window handlers normally.
      document.body.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Escape",
          bubbles: true,
          cancelable: true,
        }),
      );
      expect(windowEscape).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener("keydown", windowEscape);
    }
  });

  it("hides and closes the popover while suppressed, then reappears unless dismissed", () => {
    const { badge, root, toggleBtn, dismissBtn, popover } = mountBadge();
    badge.update("wasm", ["Tube", "DLR"]);
    expect(root.hidden).toBe(false);

    toggleBtn.click();
    expect(popover.hidden).toBe(false);
    expect(toggleBtn.getAttribute("aria-expanded")).toBe("true");

    // Suppressing hides the badge and closes the popover without dismissing it.
    badge.update("wasm", ["Tube", "DLR"], true);
    expect(root.hidden).toBe(true);
    expect(popover.hidden).toBe(true);
    expect(toggleBtn.getAttribute("aria-expanded")).toBe("false");

    // Clearing suppression restores the badge cleanly with the popover closed.
    badge.update("wasm", ["Tube", "DLR"], false);
    expect(root.hidden).toBe(false);
    expect(popover.hidden).toBe(true);

    // Explicit dismissal still wins after suppression toggles.
    dismissBtn.click();
    badge.update("wasm", ["Tube", "DLR"], true);
    badge.update("wasm", ["Tube", "DLR"], false);
    expect(root.hidden).toBe(true);
  });

  it("stays dismissed for the rest of the session after clicking dismiss", () => {
    const { badge, root, toggleBtn, dismissBtn, popover } = mountBadge();
    badge.update("wasm", ["Tube", "DLR"]);
    expect(dismissBtn.getAttribute("aria-label")).toBe(
      "Dismiss coverage notice",
    );

    toggleBtn.click();
    expect(popover.hidden).toBe(false);

    dismissBtn.click();
    expect(root.hidden).toBe(true);
    expect(popover.hidden).toBe(true);
    expect(toggleBtn.getAttribute("aria-expanded")).toBe("false");

    // Subsequent state updates must not reopen a dismissed badge.
    badge.update("wasm", ["Tube", "DLR"]);
    expect(root.hidden).toBe(true);
  });

  it("calls onOpen only when the popover opens and supports closePopover()", () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const onOpen = vi.fn();
    const badge = createBadge(host, onOpen);
    badges.push(badge);

    const toggleBtn = host.querySelector<HTMLButtonElement>(
      ".coverage-badge__toggle",
    )!;
    const popover = host.querySelector<HTMLDivElement>(
      ".coverage-badge__popover",
    )!;

    badge.update("wasm", ["Tube", "DLR"]);
    expect(onOpen).not.toHaveBeenCalled();

    // Closing when already closed is a no-op.
    badge.closePopover();
    expect(onOpen).not.toHaveBeenCalled();

    toggleBtn.click();
    expect(popover.hidden).toBe(false);
    expect(onOpen).toHaveBeenCalledTimes(1);

    badge.closePopover();
    expect(popover.hidden).toBe(true);
    expect(toggleBtn.getAttribute("aria-expanded")).toBe("false");
    expect(onOpen).toHaveBeenCalledTimes(1);
  });

  it("removes DOM elements and global listeners on dispose", () => {
    const removeDocSpy = vi.spyOn(document, "removeEventListener");
    const removeWinSpy = vi.spyOn(window, "removeEventListener");

    const { host, badge } = mountBadge();
    badge.update("wasm", ["Tube", "DLR"]);
    expect(host.querySelector(".coverage-badge")).not.toBeNull();

    badge.dispose();
    expect(host.querySelector(".coverage-badge")).toBeNull();
    expect(removeDocSpy).toHaveBeenCalledWith("click", expect.any(Function));
    expect(removeDocSpy).toHaveBeenCalledWith("keydown", expect.any(Function));
    expect(removeDocSpy).toHaveBeenCalledTimes(2);
    expect(removeWinSpy).not.toHaveBeenCalled();

    // Calling update or dispose again after disposal is a safe no-op.
    expect(() => badge.update("wasm", ["Tube", "DLR"])).not.toThrow();
    expect(() => badge.dispose()).not.toThrow();
    expect(host.querySelector(".coverage-badge")).toBeNull();
  });
});
