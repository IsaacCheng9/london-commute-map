// @vitest-environment jsdom
import { createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createInitialAppState } from "../src/state/appState";
import { SavedSearches, type SavedMenu } from "../src/ui/filters/savedMenu";
import type { SavedSearch } from "../src/ui/savedSearches";
import { getOfficeHub, hubToPinInput } from "../src/worker/types";
import { renderElement } from "./renderElement";

describe("SavedSearches preview tags and active highlight", () => {
  const cleanups: (() => void)[] = [];

  afterEach(() => {
    while (cleanups.length > 0) {
      cleanups.pop()!();
    }
    document.body.innerHTML = "";
  });

  function mount(
    searches: readonly SavedSearch[],
    options: {
      readonly currentState?: ReturnType<typeof createInitialAppState>;
      readonly onApply?: (search: SavedSearch) => void;
      readonly onRemove?: (id: string) => void;
    } = {},
  ) {
    let items = [...searches];
    let rendered!: ReturnType<typeof renderElement>;
    const apply = vi.fn((search: SavedSearch) => options.onApply?.(search));
    const remove = vi.fn((id: string) => {
      options.onRemove?.(id);
      items = items.filter((item) => item.id !== id);
      rendered.draw(buildElement());
    });
    const buildMenu = (): SavedMenu => ({
      isOpen: true,
      searches: items,
      isUnsaved: false,
      toggle: vi.fn(),
      save: vi.fn(),
      apply,
      remove,
    });
    const buildElement = () =>
      createElement(SavedSearches, {
        menu: buildMenu(),
        defaultName: "Canary Wharf \u00b7 \u226445m \u00b7 2-bed",
        isExample: false,
        ...(options.currentState ? { currentState: options.currentState } : {}),
      });

    rendered = renderElement(buildElement());
    document.body.append(rendered.root);
    cleanups.push(() => {
      rendered.unmount();
      rendered.root.remove();
    });
    return { root: rendered.root, apply, remove };
  }

  const sampleSearches: readonly SavedSearch[] = [
    {
      id: "active-one",
      name: "Canary Wharf Direct",
      query: "?a=canary_wharf&cutoff=45&beds=2&rent=1800&changes=0",
      savedAt: 300,
    },
    {
      id: "couple-one",
      name: "Couple Commute",
      query:
        "?a=bank_monument&couple=1&b=kings_cross&cutoff=45&beds=2&maxTotal=2600&buses=0",
      savedAt: 200,
    },
  ];

  it("highlights only the active search with .is-current and Active badge, and renders preview tags", () => {
    const currentState = {
      ...createInitialAppState(),
      pinA: hubToPinInput(getOfficeHub("canary_wharf")),
      maxCutoffMins: 45,
      rentBedrooms: "2bed" as const,
      maxRentGbp: 1800,
      maxChanges: 0 as const,
    };

    const { root, apply } = mount(sampleSearches, { currentState });
    const items = [...root.querySelectorAll<HTMLLIElement>(".saved-searches-item")];
    expect(items).toHaveLength(2);

    // First item matches live state.
    expect(items[0]!.classList.contains("is-current")).toBe(true);
    expect(
      items[0]!.querySelector(".saved-searches-item__badge")?.textContent,
    ).toBe("Active");
    expect(
      items[0]!
        .querySelector(".saved-searches-item__apply")
        ?.getAttribute("aria-current"),
    ).toBe("true");
    expect(
      [...items[0]!.querySelectorAll(".saved-searches-item__tag")].map(
        (el) => el.textContent,
      ),
    ).toEqual(["Canary Wharf", "\u226445m", "2-bed \u2264\u00a31.8k", "Direct"]);

    // Second item does not match live state.
    expect(items[1]!.classList.contains("is-current")).toBe(false);
    expect(items[1]!.querySelector(".saved-searches-item__badge")).toBeNull();
    expect(
      items[1]!
        .querySelector(".saved-searches-item__apply")
        ?.getAttribute("aria-current"),
    ).toBeNull();
    expect(
      [...items[1]!.querySelectorAll(".saved-searches-item__tag")].map(
        (el) => el.textContent,
      ),
    ).toEqual([
      "Bank + King's Cross",
      "\u226445m",
      "2-bed \u2264\u00a32.6k total",
      "No buses",
    ]);

    // Clicking a preview tag inside the apply button applies that saved search.
    const secondTag = items[1]!.querySelector<HTMLElement>(
      ".saved-searches-item__tag",
    )!;
    secondTag.click();
    expect(apply).toHaveBeenCalledWith(sampleSearches[1]);
  });

  it("renders preview tags without an active highlight when currentState is omitted", () => {
    const { root } = mount(sampleSearches);
    expect(root.querySelector(".saved-searches-item.is-current")).toBeNull();
    expect(root.querySelector(".saved-searches-item__badge")).toBeNull();
    expect(
      root.querySelectorAll(".saved-searches-item__tags"),
    ).toHaveLength(2);
  });

  it("restores focus cleanly after deleting saved searches", () => {
    const { root, remove } = mount(sampleSearches);
    const firstDelete = root.querySelector<HTMLButtonElement>(
      '.saved-searches-item__delete[aria-label="Delete Canary Wharf Direct"]',
    )!;
    firstDelete.focus();
    firstDelete.click();

    expect(remove).toHaveBeenCalledWith("active-one");
    expect(
      document.activeElement?.querySelector(".saved-searches-item__name")
        ?.textContent,
    ).toBe("Couple Commute");

    const remainingDelete = root.querySelector<HTMLButtonElement>(
      '.saved-searches-item__delete[aria-label="Delete Couple Commute"]',
    )!;
    remainingDelete.focus();
    remainingDelete.click();

    expect(remove).toHaveBeenCalledWith("couple-one");
    expect(document.activeElement).toBe(
      root.querySelector(".saved-searches-form__input"),
    );
  });
});
