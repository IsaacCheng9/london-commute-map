// @vitest-environment jsdom
import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { notes } from "../src/ui/figureInfo";
import { SchoolOptions, describeSchool } from "../src/ui/schoolOptions";
import type { SchoolKey, SchoolWalks } from "../src/worker/types";
import { installPopovers, removePopovers } from "./popovers";
import { renderElement } from "./renderElement";

const ALL: SchoolWalks = {
  expected_any: 4,
  expected_primary: 4,
  expected_secondary: 11,
  good_any: 5,
  good_primary: 6,
  good_secondary: 12,
  outstanding_any: 0,
  outstanding_primary: 14,
  outstanding_secondary: null,
};
const RATINGS_ONLY: SchoolWalks = {
  expected_any: 3,
  good_any: 5,
  outstanding_any: 9,
};
// Built from an Ofsted file from before report cards.
const {
  expected_any: _any,
  expected_primary: _primary,
  expected_secondary: _secondary,
  ...NO_EXPECTED
} = ALL;
const OLD: SchoolWalks = { good_any: 5 };

describe("describeSchool", () => {
  it.each([
    ["expected_any", "School (Expected+)", "4m"],
    ["expected_primary", "School (Expected+, primary)", "4m"],
    ["expected_secondary", "School (Expected+, secondary)", "11m"],
    ["good_any", "School (Good+)", "5m"],
    ["good_primary", "School (Good+, primary)", "6m"],
    ["good_secondary", "School (Good+, secondary)", "12m"],
    ["outstanding_any", "School (Outstanding)", "<1m"],
    ["outstanding_primary", "School (Outstanding, primary)", "14m"],
    [
      "outstanding_secondary",
      "School (Outstanding, secondary)",
      "none within 5\u00a0km",
    ],
  ] as const)("names the choice shown for %s", (key, label, value) => {
    expect(describeSchool(ALL, key)).toEqual({ key, label, value });
    expect(notes.school).toContain(`${label.match(/[A-Z][a-z]+\+?(?=[,)])/)![0]} `);
  });

  it("labels what older data can answer rather than what was asked for", () => {
    expect(describeSchool(RATINGS_ONLY, "outstanding_primary")).toEqual({
      key: "outstanding_any",
      label: "School (Outstanding)",
      value: "9m",
    });
    expect(describeSchool(OLD, "outstanding_primary")).toEqual({
      key: "good_any",
      label: "School (Good+)",
      value: "5m",
    });
    expect(describeSchool(NO_EXPECTED, "expected_secondary")).toEqual({
      key: "good_secondary",
      label: "School (Good+, secondary)",
      value: "12m",
    });
    expect(describeSchool(undefined, "good_any")).toBeNull();
    expect(describeSchool({}, "good_any")).toBeNull();
  });
});

describe("SchoolOptions", () => {
  let key: SchoolKey;
  let shown: { redraw: () => void; unmount: () => void } | undefined;
  let reportSizes: () => void;
  const onChange = vi.fn((next: SchoolKey) => {
    key = next;
    shown!.redraw();
  });
  const panel = () => document.querySelector<HTMLElement>(".school-options")!;
  const isOpen = () => panel().matches(":popover-open");
  const option = (text: string) =>
    [...panel().querySelectorAll("button")].find(
      (button) => button.textContent === text,
    )!;
  const pressed = () =>
    [...panel().querySelectorAll('[aria-pressed="true"]')].map(
      (button) => button.textContent,
    );
  const offered = () =>
    [...panel().querySelectorAll('[role="group"]')].map((group) =>
      group.getAttribute("aria-label"),
    );
  const ratings = () =>
    [...panel().querySelectorAll('[aria-label="Minimum rating"] button')].map(
      (button) => button.textContent,
    );

  /** Draw the button in place of any earlier one, and return it if there. */
  function mount(walks: SchoolWalks): HTMLElement {
    shown?.unmount();
    const options = () =>
      createElement(SchoolOptions, { walks, schoolKey: key, onChange });
    const { root, draw, unmount } = renderElement(options());
    document.body.append(root);
    shown = { redraw: () => draw(options()), unmount };
    return root.querySelector("button")!;
  }

  beforeEach(() => {
    document.body.replaceChildren();
    reportSizes = installPopovers();
    key = "good_any";
    onChange.mockClear();
  });

  afterEach(() => {
    shown?.unmount();
    shown = undefined;
    removePopovers();
    vi.unstubAllGlobals();
  });

  it("offers both choices and changes one without losing the other", () => {
    const button = mount(ALL);
    expect(button.getAttribute("aria-label")).toBe("School options");
    expect(isOpen()).toBe(false);
    // The browser moves the focus into it on opening, which jsdom doesn't.
    expect(panel().autofocus).toBe(true);
    button.click();
    expect(isOpen()).toBe(true);
    expect(offered()).toEqual(["Minimum rating", "Type"]);
    expect(ratings()).toEqual([
      "Expected standard or better",
      "Good or better",
      "Outstanding only",
    ]);
    expect(pressed()).toEqual(["Good or better", "Any"]);

    option("Outstanding only").click();
    expect(onChange).toHaveBeenLastCalledWith("outstanding_any");
    option("Primary").click();
    expect(onChange).toHaveBeenLastCalledWith("outstanding_primary");
    expect(pressed()).toEqual(["Outstanding only", "Primary"]);
    option("Good or better").click();
    expect(onChange).toHaveBeenLastCalledWith("good_primary");
    option("Expected standard or better").click();
    expect(onChange).toHaveBeenLastCalledWith("expected_primary");
    expect(pressed()).toEqual(["Expected standard or better", "Primary"]);
    expect(isOpen()).toBe(true);
  });

  it("shows a setting changed elsewhere, such as by Reset, on reopening", () => {
    const button = mount(ALL);
    key = "outstanding_secondary";
    shown!.redraw();
    button.click();
    expect(pressed()).toEqual(["Outstanding only", "Secondary"]);
  });

  it("offers only choices the data can answer", () => {
    expect(mount(OLD)).toBeNull();
    expect(mount({})).toBeNull();
    mount(RATINGS_ONLY).click();
    expect(offered()).toEqual(["Minimum rating"]);

    mount(NO_EXPECTED).click();
    expect(offered()).toEqual(["Minimum rating", "Type"]);
    expect(ratings()).toEqual(["Good or better", "Outstanding only"]);
  });

  /** Open the pop-out from a figure at this place, in a 768px tall window. */
  function openAt(top: number, right: number) {
    const button = mount(ALL);
    let rect = new DOMRect(0, top, right, 20);
    button.parentElement!.getBoundingClientRect = () => rect;
    Object.defineProperty(panel(), "offsetHeight", { value: 150 });
    vi.stubGlobal("innerHeight", 768);
    button.click();
    reportSizes();
    return {
      button,
      moveTo: (next: number) => (rect = new DOMRect(0, next, right, 20)),
    };
  }
  const position = () => [panel().style.left, panel().style.top];

  it.each([
    ["below the figure", 100, 300, ["200px", "125px"]],
    ["above it when there is no room below", 700, 300, ["200px", "545px"]],
    ["8px from the left edge", 100, 60, ["8px", "125px"]],
  ])("opens %s", (_name, top, right, expected) => {
    openAt(top, right);
    expect(position()).toEqual(expected);
  });

  it.each([
    ["below", 580, 620, "645px", "465px"],
    ["above", 620, 580, "425px", "605px"],
  ])(
    "stays %s its figure until it closes",
    (_side, from, to, held, reopened) => {
      const { button, moveTo } = openAt(from, 300);
      moveTo(to);
      option("Outstanding only").click();
      expect(position()[1]).toBe(held);
      button.click();
      button.click();
      reportSizes();
      expect(position()[1]).toBe(reopened);
    },
  );

  it("closes on Escape without the key reaching the panel behind", () => {
    const behind = vi.fn();
    window.addEventListener("keydown", behind);
    const escape = () =>
      document.body.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
      );
    mount(ALL).click();
    escape();
    expect(isOpen()).toBe(false);
    expect(behind).not.toHaveBeenCalled();
    escape();
    expect(behind).toHaveBeenCalledTimes(1);
    window.removeEventListener("keydown", behind);
  });

  it("closes with its close button or when its own panel goes away", () => {
    const button = mount(ALL);
    button.click();
    panel()
      .querySelector<HTMLElement>('[aria-label="Close school options"]')!
      .click();
    expect(isOpen()).toBe(false);

    button.click();
    reportSizes();
    expect(isOpen()).toBe(true);
    button.parentElement!.hidden = true;
    reportSizes();
    expect(isOpen()).toBe(false);
  });

  it("stays open while the figure is redrawn, and goes with its button", () => {
    mount(ALL).click();
    const opened = panel();
    shown!.redraw();
    expect(panel()).toBe(opened);
    expect(isOpen()).toBe(true);
    shown!.unmount();
    expect(panel()).toBeNull();
    // Nothing still listens for Escape.
    const escape = new KeyboardEvent("keydown", { key: "Escape", cancelable: true });
    window.dispatchEvent(escape);
    expect(escape.defaultPrevented).toBe(false);
  });

  it("leaves out the button in browsers without pop-out support", () => {
    removePopovers();
    expect(mount(ALL)).toBeNull();
  });
});
