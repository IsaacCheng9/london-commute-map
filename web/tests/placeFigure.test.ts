// @vitest-environment jsdom
import { createElement, Fragment } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PlaceFigure, formatQuickest } from "../src/ui/placeFigure";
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
const THREE: NearestPlaces = {
  park: {
    name: "",
    lat: 51.5,
    lng: -0.16,
    mins: 0,
    alternatives: [
      { name: "Green Park", lat: 51.504, lng: -0.144, mins: 9 },
      { name: "Regent's Park", lat: 51.53, lng: -0.15, mins: 21 },
    ],
  },
  good_any: {
    ...PLACES.good_any!,
    mins: 5,
    alternatives: [
      { name: "Hill Academy", lat: 51.53, lng: -0.13, phase: "Secondary", rating: "outstanding", mins: 8 },
      { name: "Third School", lat: 51.54, lng: -0.13, mins: 12 },
    ],
  },
};
const FIGURES = [
  { id: "park", text: "Park 6m" },
  { id: "gym", text: "2m", spokenName: "Gym 2m" },
  { id: "good_any", text: "School (Good+) 5m" },
  { id: "gp", text: "GP 4m" },
] as const;
const figures = (places: NearestPlaces | undefined, drives?: boolean) =>
  createElement(
    Fragment,
    null,
    ...FIGURES.map((figure) => createElement(PlaceFigure, { ...figure, places, drives })),
  );
let panel: HTMLElement;
let showPlaces: (places: NearestPlaces | undefined, drives?: boolean) => void;
let unmount: () => void;
const tips = () => document.querySelectorAll<HTMLElement>(".figure-tip");
const items = () => [...tips()[0]!.querySelectorAll('ol[role="list"] > li')].map((item) => item.textContent);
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
  showPlaces = (places, drives) => shown.draw(figures(places, drives));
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

it("lists three places in order, each with its link and minutes", () => {
  showPlaces(THREE);
  button("park").click();
  const [tip] = tips();
  expect(tip!.querySelector("strong")!.textContent).toBe("Nearest parks on Google Maps");
  expect(items()).toEqual(["Unnamed park <1m", "Green Park 9m", "Regent's Park 21m"]);
  expect(
    [...tip!.querySelectorAll("a")].map((link) => [link.textContent, link.href.split("query=")[1]]),
  ).toEqual([
    ["Unnamed park", "51.5,-0.16"],
    ["Green Park", "51.504,-0.144"],
    ["Regent's Park", "51.53,-0.15"],
  ]);
  // The figure on the page is still the nearest park's.
  expect(button("park").textContent).toBe("Park 6m");
  expect(button("park").getAttribute("aria-description")).toBe("Unnamed park, nearest park");
});

it.each([
  [null, "none within 5\u00a0km"],
  [0, "<1m"],
  // The drive would take 9 minutes for both of these.
  [13, "13m"],
  [14, "9m drive"],
  [34, "13m drive"],
  [83, "23m drive"],
])("gives a drive that saves 5 minutes for a walk of %o", (mins, text) => {
  expect(formatQuickest(mins, true)).toBe(text);
  expect(formatQuickest(mins, false)).not.toContain("drive");
});

it("lists the walk and the drive to each place for someone with a car", () => {
  showPlaces(THREE, true);
  button("park").click();
  expect(items()).toEqual([
    "Unnamed park <1m walk \u00b7 6m drive",
    "Green Park 9m walk \u00b7 8m drive",
    "Regent's Park 21m walk \u00b7 10m drive",
  ]);
  // Without the car, the open box would be out of date.
  showPlaces(THREE);
  expect(tips()).toHaveLength(0);
});

it("gives each school its own type and rating", () => {
  showPlaces(THREE);
  button("good_any").click();
  expect(items()).toEqual([
    "Argyle Primary School 5m Primary \u00b7 Ofsted: Good or better",
    "Hill Academy 8m Secondary \u00b7 Ofsted: Outstanding",
    "Third School 12m School",
  ]);
  expect(button("good_any").getAttribute("aria-description")).toBe(
    "Argyle Primary School, Primary \u00b7 Ofsted: Good or better",
  );
});

it("shows the name as text and a safe link on tap, one at a time", () => {
  showPlaces(PLACES);
  button("park").click();
  expect(tips()).toHaveLength(1);
  // Older data has one place, without its minutes.
  expect(tips()[0]!.querySelector("strong")!.textContent).toBe("Nearest park on Google Maps");
  expect(items()).toEqual(["<b>Hyde</b> Park"]);
  expect(tips()[0]!.querySelector("b")).toBeNull();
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

it("lets the pointer and the keyboard reach every link", () => {
  vi.useFakeTimers();
  showPlaces(THREE);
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
  for (const link of tips()[0]!.querySelectorAll("a")) {
    link.focus();
    expect(tips()).toHaveLength(1);
  }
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
  expect(items()).toEqual(["Regent's Park"]);

  // The nearest can stay the same while the others change.
  showPlaces(THREE);
  park.click();
  showPlaces(structuredClone(THREE));
  expect(tips()).toHaveLength(1);
  const { alternatives, ...nearest } = THREE.park!;
  showPlaces({ park: { ...nearest, alternatives: alternatives!.slice(1) } });
  expect(tips()).toHaveLength(0);
  park.click();
  expect(items()).toEqual(["Unnamed park <1m", "Regent's Park 21m"]);
});
