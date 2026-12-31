// @vitest-environment jsdom
import { createElement } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { TickBoxes } from "../src/ui/filters/fields";
import { renderElement } from "./renderElement";

const WALK = { value: "walk", label: "Walk", isTicked: true };
const CYCLE = { value: "cycle", label: "Cycle", isTicked: false };
const DRIVE = { value: "drive", label: "Drive", isTicked: true, hidden: true };

function setup() {
  const onTick = vi.fn<(ticked: readonly string[]) => void>();
  const draw = (boxes: readonly (typeof WALK | typeof DRIVE)[]) =>
    createElement(TickBoxes<string>, { boxes, boxClassName: "box", onTick });
  const { root, draw: redraw } = renderElement(draw([DRIVE, WALK, CYCLE]));
  // Boxes only report a press while they are on the page.
  document.body.append(root);
  const box = (value: string) =>
    root.querySelector<HTMLInputElement>(`[value="${value}"]`)!;
  return { root, box, onTick, redraw: (...boxes: Parameters<typeof draw>[0]) => redraw(draw(boxes)) };
}

afterEach(() => document.body.replaceChildren());

it("reports every ticked box in their order, with ones that can't be used", () => {
  const { box, onTick } = setup();
  box("cycle").click();
  expect(onTick).toHaveBeenLastCalledWith(["drive", "walk", "cycle"]);
  box("walk").click();
  expect(onTick).toHaveBeenLastCalledWith(["drive"]);
});

it("leaves the ticks to whoever draws it", () => {
  const { box, redraw } = setup();
  box("cycle").click();
  expect(box("cycle").checked).toBe(false);
  redraw(WALK, { ...CYCLE, isTicked: true });
  expect(box("cycle").checked).toBe(true);
});

it("names each box by its label, and hides one with its label", () => {
  const { root, box } = setup();
  expect(root.querySelector("[role=group]")!.textContent).toBe("DriveWalkCycle");
  expect(box("walk").labels![0]!.textContent).toBe("Walk");
  expect(box("drive").labels![0]!.hidden).toBe(true);
  expect(box("walk").labels![0]!.hidden).toBe(false);
});
