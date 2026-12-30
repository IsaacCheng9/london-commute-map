// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { placeFigure, showPlaces } from "../src/ui/placeFigure";
import type { NearestPlaces } from "../src/worker/types";
import { installPopovers, removePopovers } from "./popovers";

const PLACES: NearestPlaces = {
  park: { name: "<b>Hyde</b> Park", lat: 51.5, lng: -0.16 },
  gym: { name: "", lat: 51.6, lng: 0 },
  good_any: {
    name: "Argyle Primary School",
    lat: 51.52,
    lng: -0.12,
    phase: "Primary",
    rating: "good",
  },
};
let panel: HTMLElement;
const tips = () => document.querySelectorAll<HTMLElement>(".figure-tip");
const button = (key: string) =>
  panel.querySelector<HTMLButtonElement>(`[data-place="${key}"] button`)!;
const press = (key: string) =>
  document.activeElement!.dispatchEvent(
    new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }),
  );
const point = (target: Element, type: string, pointerType = "mouse") =>
  target.dispatchEvent(new PointerEvent(type, { pointerType, bubbles: type === "pointerdown" }));

beforeEach(() => {
  installPopovers();
  panel = document.createElement("aside");
  panel.append(
    placeFigure("park", "Park 6m"),
    placeFigure("gym", "2m", "Gym 2m"),
    placeFigure("good_any", "School (Good+) 5m"),
    placeFigure("gp", "GP 4m"),
  );
  document.body.append(panel);
});

afterEach(() => {
  vi.useRealTimers();
  document.body.replaceChildren();
  removePopovers();
});

it("keeps plain text until names arrive, and for places without one", () => {
  const text = panel.textContent;
  showPlaces(panel, undefined);
  expect(panel.querySelector("button")).toBeNull();
  showPlaces(panel, PLACES);
  const first = button("park");
  showPlaces(panel, PLACES);
  expect(button("park")).toBe(first);
  expect(panel.textContent).toBe(text);
  expect(panel.querySelectorAll("button")).toHaveLength(3);
  expect(button("gym").getAttribute("aria-label")).toBe("Gym 2m");
});

it("shows the name as text, a detail and a safe link on tap, one at a time", () => {
  showPlaces(panel, PLACES);
  button("park").click();
  expect(tips()).toHaveLength(1);
  expect(tips()[0]!.querySelector("strong")!.textContent).toBe("<b>Hyde</b> Park");
  expect(tips()[0]!.querySelector("b")).toBeNull();
  expect(tips()[0]!.textContent).toContain("Nearest park");
  const link = tips()[0]!.querySelector("a")!;
  expect(link.href).toBe("https://www.google.com/maps/search/?api=1&query=51.5,-0.16");
  expect([link.target, link.rel]).toEqual(["_blank", "noopener noreferrer"]);

  button("gym").click();
  expect(tips()).toHaveLength(1);
  expect(tips()[0]!.textContent).toContain("Unnamed gym");
  button("good_any").click();
  expect(tips()[0]!.textContent).toContain("Primary \u00b7 Ofsted: Good or better");

  point(tips()[0]!.querySelector("a")!, "pointerdown", "touch");
  expect(tips()).toHaveLength(1);
  point(document.body, "pointerdown", "touch");
  expect(tips()).toHaveLength(0);
});

it.each([
  { side: "below", top: 200, expected: "220px" },
  { side: "above", top: 700, expected: "600px" },
])("touches its figure when $side, so no other opens on the way", ({ top, expected }) => {
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(100);
  showPlaces(panel, PLACES);
  const park = button("park");
  vi.spyOn(park, "getBoundingClientRect").mockReturnValue(new DOMRect(100, top, 60, 20));
  point(park, "pointerenter");
  expect(tips()[0]!.style.top).toBe(expected);
  vi.restoreAllMocks();
});

it("lets the pointer and the keyboard reach the link", () => {
  vi.useFakeTimers();
  showPlaces(panel, PLACES);
  const park = button("park");
  point(park, "pointerenter");
  point(park, "pointerleave");
  point(tips()[0]!, "pointerenter");
  vi.advanceTimersByTime(500);
  expect(tips()).toHaveLength(1);
  point(tips()[0]!, "pointerleave");
  vi.advanceTimersByTime(500);
  expect(tips()).toHaveLength(0);

  park.focus();
  expect(park.nextElementSibling).toBe(tips()[0]);
  tips()[0]!.querySelector("a")!.focus();
  expect(tips()).toHaveLength(1);
  press("Escape");
  expect(tips()).toHaveLength(0);
  expect(document.activeElement).toBe(park);

  park.blur();
  park.focus();
  tips()[0]!.querySelector("a")!.focus();
  (document.activeElement as HTMLElement).blur();
  expect(tips()).toHaveLength(0);
});
