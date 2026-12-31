// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { airReading, explain, notes } from "../src/ui/figureInfo";

function setup() {
  const panel = document.createElement("aside");
  panel.textContent = "P90";
  document.body.append(panel);
  return explain(panel, notes.fragility);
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

it.each([["h2", "P90"], ["h3", "P90"], ["th", "P90"], ["span", null], ["dt", null], ["div", null]])(
  "names a %s only where its role allows it",
  (tag, name) => {
    const label = document.createElement(tag!);
    label.textContent = "P90";
    explain(label, notes.fragility);
    expect(label.getAttribute("aria-label")).toBe(name);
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
  expect(notes.travel).toBe(
    "Travel is the cheapest way for an adult to pay for this commute on the number of days shown, which you can change: pay as you go, a monthly Travelcard or bus pass, or a day return with some railcards. Pay as you go trains cost more if you touch in from 06:30 to 09:29 or 16:00 to 18:59, so your arrival and leaving times matter. Evening trips from further out that end in Zone 1 don't cost more. National Rail often costs more than the Tube, and using both on one trip can cost more again. A season ticket between two National Rail stations can be cheaper, but isn't included. From a station outside the fare zones, the price is usually for contactless there and back. 'Up to' means that a season ticket, and sometimes a weekly cap, isn't included, so you will often pay less. The note says if a day return may cost less too. The price is \u00a30 if the route shown is all walking or cycling. If you drive to the station, it includes parking once for each office day, but not petrol. With two workplaces, it adds both people's costs with the same days and railcard.",
  );
  expect(notes.zone).toMatch(
    /It is blank if the stop nearest home has no zone, such as a bus stop or pier, or if the longer commute is all walking or cycling\.$/,
  );
});
