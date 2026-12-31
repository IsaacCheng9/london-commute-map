// @vitest-environment jsdom
import { expect, it, vi } from "vitest";
import { ASPECTS, ASPECT_KEYS, type AspectKey } from "../src/map/areaAspects";
import { createInitialAppState } from "../src/state/appState";
import { buildWhatMatters } from "../src/ui/whatMattersSection";
import type { AreaFigures } from "../src/worker/types";

const figures: AreaFigures = {
  h3Indexes: ["a"],
  noiseDb: Uint8Array.of(50),
  parkWalkMins: Uint8Array.of(4),
  schoolWalkMins: {},
};

function build() {
  const onChange = vi.fn<(matters: readonly AspectKey[]) => void>();
  const section = buildWhatMatters(onChange);
  // Boxes only report a click while they are on the page.
  document.body.replaceChildren(section.root);
  const update = (
    areaFigures: AreaFigures | null | undefined,
    whatMatters: readonly AspectKey[] = [],
  ) => section.update({ ...createInitialAppState(), areaFigures, whatMatters });
  const box = (key: AspectKey) =>
    section.root.querySelector<HTMLInputElement>(`[value="${key}"]`)!;
  const shown = () => ASPECT_KEYS.filter((key) => !box(key).closest("[hidden]"));
  return { ...section, onChange, update, box, shown };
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
