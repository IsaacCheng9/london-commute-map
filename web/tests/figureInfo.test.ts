// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { airReading, explain, notes } from "../src/ui/figureInfo";

function setup() {
  const panel = document.createElement("aside");
  panel.textContent = "P90";
  document.body.append(panel);
  return explain(panel, notes.p90);
}

const tooltip = () => document.querySelector('[role="tooltip"]');

afterEach(() => {
  document.body.replaceChildren();
});

it("describes the figure on focus and consumes only the first Escape", () => {
  const button = setup();
  const panelClose = vi.fn();
  window.addEventListener("keydown", panelClose);
  try {
    expect(button.getAttribute("aria-label")).toBe("Explain P90");
    expect(button.getAttribute("aria-description")).toBe(notes.p90);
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

it("opens on hover and dismisses on pointer leave", () => {
  const button = setup();
  button.dispatchEvent(new PointerEvent("pointerenter", { pointerType: "mouse" }));
  expect(tooltip()).not.toBeNull();
  button.dispatchEvent(new PointerEvent("pointerleave"));
  expect(tooltip()).toBeNull();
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
