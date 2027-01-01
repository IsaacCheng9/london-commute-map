// @vitest-environment jsdom
import { createElement } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { airConditioningNote } from "../src/ui/airConditioning";
import { crowdingNote } from "../src/ui/crowding";
import { Explain } from "../src/ui/explain";
import { airReading, costNote, lineNote, notes } from "../src/ui/figureInfo";
import { floodNote, noiseNote } from "../src/ui/noiseFlood";
import { renderElement } from "./renderElement";

function setup() {
  const panel = document.createElement("aside");
  const { root } = renderElement(
    createElement(Explain, { name: "P90", note: notes.fragility }),
  );
  panel.append(root);
  document.body.append(panel);
  return root.querySelector("button")!;
}

const tooltip = () => document.querySelector('[role="tooltip"]');

afterEach(() => {
  vi.useRealTimers();
  document.body.replaceChildren();
});

it("describes the figure on focus and consumes only the first Escape", () => {
  const button = setup();
  const panelClose = vi.fn();
  window.addEventListener("keydown", panelClose);
  try {
    expect(button.getAttribute("aria-label")).toBe("Explain P90");
    expect(button.getAttribute("aria-description")).toBe(notes.fragility);
    button.focus();
    expect(button.getAttribute("aria-describedby")).toBe(tooltip()?.id);
    expect(tooltip()?.textContent).toBe(button.getAttribute("aria-description"));
    const escape = () => button.dispatchEvent(new KeyboardEvent("keydown", {
      key: "Escape", bubbles: true,
    }));
    escape();
    expect(tooltip()).toBeNull();
    expect(document.activeElement).toBe(button);
    expect(panelClose).not.toHaveBeenCalled();
    escape();
    expect(panelClose).toHaveBeenCalledOnce();
  } finally {
    window.removeEventListener("keydown", panelClose);
  }
});

it("says which journeys home the times leave out", () => {
  expect(notes.times).toContain("leaves out trains that start late in the evening");
  expect(notes.saturdayHome).toContain(
    "the shortest journey home that leaves between 23:30 and around midnight",
  );
});

it("toggles by click and dismisses on blur or outside press", () => {
  const button = setup();
  button.click();
  expect(tooltip()).not.toBeNull();
  button.click();
  expect(tooltip()).toBeNull();
  button.click();
  expect(tooltip()).not.toBeNull();
  button.blur();
  expect(tooltip()).toBeNull();
  button.click();
  expect(tooltip()).not.toBeNull();
  document.body.dispatchEvent(new Event("pointerdown", { bubbles: true }));
  expect(tooltip()).toBeNull();
});

const pointer = (target: Element, type: string, pointerType = "mouse") =>
  target.dispatchEvent(new PointerEvent(type, { pointerType, bubbles: type === "pointerdown" }));

it("stays open while the pointer is over the button or the box", () => {
  vi.useFakeTimers();
  const button = setup();
  pointer(button, "pointerenter");
  pointer(button, "pointerleave");
  vi.advanceTimersByTime(100);
  pointer(tooltip()!, "pointerenter");
  vi.advanceTimersByTime(1000);
  expect(tooltip()).not.toBeNull();
  pointer(tooltip()!, "pointerleave");
  vi.advanceTimersByTime(100);
  pointer(button, "pointerenter");
  vi.advanceTimersByTime(1000);
  expect(tooltip()).not.toBeNull();
  pointer(button, "pointerleave");
  pointer(tooltip()!, "pointerenter");
  pointer(tooltip()!, "pointerleave");
  vi.advanceTimersByTime(1000);
  expect(tooltip()).toBeNull();
});

it("closes on a second press of the words inside its button", () => {
  const button = setup();
  const words = document.createElement("span");
  button.append(words);
  for (const isOpen of [true, false]) {
    pointer(words, "pointerdown");
    words.click();
    expect(tooltip() !== null).toBe(isOpen);
  }
});

it("ignores touch hover, leaving the tap to open it", () => {
  const button = setup();
  pointer(button, "pointerenter", "touch");
  expect(tooltip()).toBeNull();
  button.click();
  expect(tooltip()).not.toBeNull();
});

it("keeps focus on the button when the box is pressed", () => {
  const button = setup();
  button.click();
  pointer(tooltip()!, "pointerdown");
  const press = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
  tooltip()!.dispatchEvent(press);
  expect(press.defaultPrevented).toBe(true);
  expect(tooltip()).not.toBeNull();
});

it.each(["Escape", "outside press", "another explanation"])(
  "closes at once on %s during the closing delay and leaves no timer",
  (how) => {
    vi.useFakeTimers();
    const button = setup();
    const other = setup();
    pointer(button, "pointerenter");
    const box = tooltip()!;
    pointer(button, "pointerleave");
    expect(vi.getTimerCount()).toBe(1);
    if (how === "Escape") window.dispatchEvent(new KeyboardEvent("keydown", { key: how }));
    else if (how === "outside press") pointer(document.body, "pointerdown");
    else pointer(other, "pointerenter");
    expect(box.isConnected).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    pointer(button, "pointerleave");
    expect(vi.getTimerCount()).toBe(0);
  },
);

it.each(["scroll", "resize"])("follows its button on %s", (type) => {
  const button = setup();
  const place = (left: number, top: number) =>
    vi.spyOn(button, "getBoundingClientRect").mockReturnValue(new DOMRect(left, top, 20, 20));
  place(100, 200);
  button.click();
  const box = tooltip() as HTMLElement;
  expect([box.style.left, box.style.top]).toEqual(["110px", "225px"]);
  place(300, 50);
  // Scroll events from a panel do not bubble, so listen for them on the way down.
  document.querySelector("aside")!.dispatchEvent(new Event(type, { bubbles: type === "resize" }));
  expect([box.style.left, box.style.top]).toEqual(["310px", "75px"]);
});

it("stays beside its button when a redraw moves it", async () => {
  const button = setup();
  let top = 100;
  button.getBoundingClientRect = () => new DOMRect(200, top, 20, 20);
  button.click();
  expect(document.querySelector<HTMLElement>(".figure-tip")!.style.top).toBe("125px");
  top = 160;
  document.body.prepend("A row that was not there before");
  await vi.waitFor(() =>
    expect(document.querySelector<HTMLElement>(".figure-tip")!.style.top).toBe("185px"),
  );
});

it("closes when a redraw removes its button", async () => {
  const button = setup();
  button.dispatchEvent(new PointerEvent("pointerenter", { pointerType: "mouse" }));
  expect(tooltip()).not.toBeNull();
  document.querySelector("aside")!.replaceChildren("P90");
  await vi.waitFor(() => expect(tooltip()).toBeNull());
});

it.each([
  ["no2", 10, "Meets WHO guideline"],
  ["no2", 10.1, "Above WHO guideline"],
  ["no2", 40, "Above WHO guideline"],
  ["no2", 40.1, "Above UK limit"],
  ["pm25", 5, "Meets WHO guideline"],
  ["pm25", 5.1, "Above WHO guideline"],
  ["pm25", 10, "Above WHO guideline"],
  ["pm25", 10.1, "Above 2040 target"],
  ["pm25", 20, "Above 2040 target"],
  ["pm25", 20.1, "Above UK limit"],
] as const)("compares %s at %s with annual thresholds", (kind, value, rating) => {
  expect(airReading(kind, value)).toContain(rating);
});

it.each([undefined, 0, -1, NaN, Infinity])("omits invalid reading %s", (value) => {
  expect(airReading("no2", value)).toBeNull();
});

it("describes the travel price as the cheapest option, not only a ticket", () => {
  expect(notes.travel).toMatch(/^Travel is the cheapest way for an adult to pay/);
  for (const text of [
    "touch in from 06:30 to 09:29 or 16:00 to 18:59",
    "'Up to' means that a season ticket, and sometimes a weekly cap, is left out",
    "parking, but not petrol",
    "Two workplaces add both people's costs",
  ]) {
    expect(notes.travel).toContain(text);
  }
  expect(notes.railcard).toContain("Some also cut an Anytime Day Return at peak times");
  expect(notes.zone).toMatch(
    /blank if the nearest stop has none, such as a pier, or if you walk or cycle all the way\.$/,
  );
});

it("keeps the longest boxes short enough to read at a glance", () => {
  const count = (...texts: string[]) => texts.join(" ").split(/\s+/).length;
  const { frequency, amenities, shops, goingOut, speeds, median, air } = notes;
  const lines = lineNote(["tube", "national_rail", "bus"]);
  expect(count(notes.times)).toBeLessThanOrEqual(125);
  expect(count(frequency, lines, crowdingNote, airConditioningNote)).toBeLessThanOrEqual(120);
  expect(count(costNote(true, true))).toBeLessThanOrEqual(300);
  expect(
    count(amenities, shops, goingOut, speeds, median, air, noiseNote, floodNote),
  ).toBeLessThanOrEqual(250);
});
