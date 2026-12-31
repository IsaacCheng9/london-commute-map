// @vitest-environment jsdom
import { createElement, Fragment } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PlaceFigure } from "../src/ui/placeFigure";
import type { NearestPlaces } from "../src/worker/types";
import { installPopovers, removePopovers } from "./popovers";
import { renderElement } from "./renderElement";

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
const FIGURES = [
  { id: "park", text: "Park 6m" },
  { id: "gym", text: "2m", spokenName: "Gym 2m" },
  { id: "good_any", text: "School (Good+) 5m" },
  { id: "gp", text: "GP 4m" },
] as const;
const figures = (places: NearestPlaces | undefined) =>
  createElement(
    Fragment,
    null,
    ...FIGURES.map((figure) => createElement(PlaceFigure, { ...figure, places })),
  );
let panel: HTMLElement;
let showPlaces: (places: NearestPlaces | undefined) => void;
let unmount: () => void;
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
  const shown = renderElement(figures(undefined));
  ({ root: panel, unmount } = shown);
  showPlaces = (places) => shown.draw(figures(places));
  document.body.append(panel);
});

afterEach(() => {
  vi.useRealTimers();
  unmount();
  document.body.replaceChildren();
  removePopovers();
});

it("keeps plain text until names arrive, and for places without one", () => {
  const text = panel.textContent;
  showPlaces(undefined);
  expect(panel.querySelector("button")).toBeNull();
  showPlaces(PLACES);
  const first = button("park");
  showPlaces(PLACES);
  expect(button("park")).toBe(first);
  expect(panel.textContent).toBe(text);
  expect(panel.querySelectorAll("button")).toHaveLength(3);
  expect(button("gym").getAttribute("aria-label")).toBe("Gym 2m");
});

it("shows the name as text, a detail and a safe link on tap, one at a time", () => {
  showPlaces(PLACES);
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
  showPlaces(PLACES);
  const park = button("park");
  vi.spyOn(park, "getBoundingClientRect").mockReturnValue(new DOMRect(100, top, 60, 20));
  point(park, "pointerenter");
  expect(tips()[0]!.style.top).toBe(expected);
  vi.restoreAllMocks();
});

it("lets the pointer and the keyboard reach the link", () => {
  vi.useFakeTimers();
  showPlaces(PLACES);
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

it("keeps its box open when redrawn, but not once it names another place", () => {
  showPlaces(PLACES);
  const park = button("park");
  park.click();
  showPlaces({ ...PLACES, gym: undefined });
  expect(tips()).toHaveLength(1);
  showPlaces({ ...PLACES, park: { name: "Regent's Park", lat: 51.53, lng: -0.15 } });
  expect(tips()).toHaveLength(0);
  expect(button("park")).toBe(park);
  park.click();
  expect(tips()[0]!.textContent).toContain("Regent's Park");
});
