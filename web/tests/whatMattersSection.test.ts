// @vitest-environment jsdom
import { createElement } from "react";
import { expect, it, vi } from "vitest";
import { ASPECTS, ASPECT_KEYS, type AspectKey } from "../src/map/areaAspects";
import { createInitialAppState } from "../src/state/appState";
import type { ControlPanelHandlers, FilterProps } from "../src/ui/filters/view";
import { WhatMatters } from "../src/ui/filters/whatMatters";
import type { AreaFigures } from "../src/worker/types";
import { renderElement } from "./renderElement";

const figures: AreaFigures = {
  h3Indexes: ["a"],
  noiseDb: Uint8Array.of(50),
  parkWalkMins: Uint8Array.of(4),
  schoolWalkMins: {},
};

function build() {
  const onChange = vi.fn<(matters: readonly AspectKey[]) => void>();
  const handlers = { onWhatMattersChange: onChange } as Partial<ControlPanelHandlers>;
  const view = (
    areaFigures?: AreaFigures | null,
    whatMatters: readonly AspectKey[] = [],
  ) =>
    createElement(WhatMatters, {
      state: { ...createInitialAppState(), areaFigures, whatMatters },
      handlers: handlers as ControlPanelHandlers,
      workplaces: {} as FilterProps["workplaces"],
    });
  const { root: host, draw } = renderElement(view());
  const root = host.querySelector("section")!;
  // Boxes only report a click while they are on the page.
  document.body.replaceChildren(host);
  const update = (...changes: Parameters<typeof view>) => draw(view(...changes));
  const box = (key: AspectKey) =>
    root.querySelector<HTMLInputElement>(`[value="${key}"]`)!;
  const shown = () => ASPECT_KEYS.filter((key) => !box(key).closest("[hidden]"));
  return { root, onChange, update, box, shown };
}

it("offers everything that areas are compared on, by the same names", () => {
  const { root, update, shown } = build();
  // Show them while the figures load, as most maps have them all.
  update(undefined);
  expect(shown()).toEqual(ASPECT_KEYS);
  const names = [...root.querySelectorAll("label > span")];
  expect(names.map((name) => name.firstChild!.textContent!.trim())).toEqual(
    ASPECT_KEYS.map((key) => ASPECTS[key].label),
  );
});

it("says in the box for quiet streets that aircraft aren't counted", () => {
  const { box } = build();
  expect(box("quiet").labels![0]!.textContent).toBe(
    "Quiet streets \u00b7 aircraft not counted",
  );
});

it("leaves out what the map's data lacks, or all of it with no data", () => {
  const { root, update, shown } = build();
  update(figures);
  expect(shown()).toEqual(["quiet", "parks"]);
  expect(root.hidden).toBe(false);
  update(null);
  expect(root.hidden).toBe(true);
});

it("changes one thing at a time, and keeps what this data can't answer", () => {
  const { update, box, onChange } = build();
  update(figures, ["quiet", "gym"]);
  expect(box("quiet").checked).toBe(true);
  expect(box("parks").checked).toBe(false);
  box("parks").click();
  expect(onChange).toHaveBeenLastCalledWith(["quiet", "parks", "gym"]);
  update(figures, ["quiet", "parks", "gym"]);
  box("quiet").click();
  expect(onChange).toHaveBeenLastCalledWith(["parks", "gym"]);
  // Reset, links and saved searches change the boxes too.
  update(figures);
  expect(box("parks").checked).toBe(false);
});

it("starts folded with a short summary, and names chosen aspects when closed", () => {
  const { root, update } = build();
  const fold = root.querySelector<HTMLDetailsElement>(".fold")!;
  expect(fold.open).toBe(false);
  expect(fold.querySelector("h2")!.textContent).toBe("What matters to you?");
  expect(fold.querySelector(".fold__value")!.textContent).toBe("");
  expect(fold.querySelector(".fold__line")!.textContent).toBe("Ranks Top areas");

  update(figures, ["quiet", "parks"]);
  expect(fold.querySelector(".fold__value")!.textContent).toBe("2 chosen");
  expect(fold.querySelector(".fold__line")!.textContent).toBe(
    "Quiet streets, Park",
  );
});

it("omits hidden ticked aspects from the closed fold count and summary line", () => {
  const { root, update } = build();
  const fold = root.querySelector<HTMLDetailsElement>(".fold")!;

  update(figures, ["quiet", "gym"]);
  expect(fold.querySelector(".fold__value")!.textContent).toBe("1 chosen");
  expect(fold.querySelector(".fold__line")!.textContent).toBe("Quiet streets");

  update(figures, ["gym"]);
  expect(fold.querySelector(".fold__value")!.textContent).toBe("");
  expect(fold.querySelector(".fold__line")!.textContent).toBe("Ranks Top areas");
});
