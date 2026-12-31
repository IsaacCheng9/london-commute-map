// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { TimeChart } from "../src/ui/areaDetails/byTime";
import { describeByTime } from "../src/ui/areaDetails/byTimeText";
import {
  COMMUTE_TIME_OPTIONS,
  TIMETABLE_START_MINS,
  type WeekdayTrip,
} from "../src/worker/types";
import { renderElement } from "./renderElement";

function build(
  times: readonly (number | null)[],
  {
    trip = "morning",
    chosen = trip === "morning" ? 540 : 1050,
    twoWorkplaces = false,
    edgeMins = trip === "morning" ? TIMETABLE_START_MINS : 1350,
  }: {
    trip?: WeekdayTrip;
    chosen?: number;
    twoWorkplaces?: boolean;
    edgeMins?: number;
  } = {},
) {
  const { line, ...chart } = describeByTime(
    ...([{ times, edgeMins }, trip, chosen, twoWorkplaces] as const),
  );
  const root = renderElement(createElement(TimeChart, chart)).root.firstElementChild!;
  const items = [...root.querySelectorAll("li")];
  return {
    line,
    items,
    spoken: items.map((li) => li.querySelector(".sr-only")!.textContent),
    note: root.lastElementChild!.textContent!,
    heights: items.map((li) => parseFloat(li.querySelector("i")!.style.minHeight)),
    clocks: items.map((li) => li.lastElementChild!.lastChild!.textContent!.trim()),
  };
}

const morning = (changes: Record<number, number | null>, usual = 40) =>
  COMMUTE_TIME_OPTIONS.morning.map((time) =>
    time in changes ? changes[time]! : usual,
  );
const evening = (changes: Record<number, number | null>, usual = 40) =>
  COMMUTE_TIME_OPTIONS.evening.map((time) =>
    time in changes ? changes[time]! : usual,
  );

describe("commute by time", () => {
  it("recommends the closest of the quickest times when the chosen one is slower", () => {
    const { line } = build(morning({ 450: 38, 525: 38, 540: 52 }));
    expect(line).toBe(
      "Quickest if you arrive by 08:45: 38 min, against 52 min at 09:00",
    );
    expect(build(evening({ 1095: 27, 1110: 27 }), { trip: "evening" }).line).toBe(
      "Quickest if you leave at 18:15: 27 min, against 40 min at 17:30",
    );
  });

  it("suggests the closest time that is nearly as quick as the best", () => {
    const { line } = build(
      [95, 95, 95, 95, 95, 95, 83, 83, 83, 83, 83, 82, 82],
      { trip: "evening" },
    );
    expect(line).toBe(
      "Quicker if you leave at 18:00: 83 min, against 95 min at 17:30",
    );
    // Go no closer for 3 minutes more.
    expect(build(morning({ 450: 30, 525: 33 })).line).toContain(
      "Quickest if you arrive by 07:30: 30 min",
    );
    // Take the quicker of two that are as close.
    expect(build(morning({ 525: 31, 555: 30 })).line).toContain(
      "Quickest if you arrive by 09:15: 30 min",
    );
    expect(build(morning({ 525: 30, 555: 31 })).line).toContain(
      "Quickest if you arrive by 08:45: 30 min",
    );
  });

  it("compares nothing with a chosen time that may look too slow", () => {
    // A real area to King's Cross, whose 19:30 is 104 min in longer data.
    const home = [101, 101, 101, 103, 114, 106, 106, 106, 114, 106, 106, 106, 112];
    const old = { trip: "evening", chosen: 1170, edgeMins: 1260 } as const;
    expect(build(home, old).line).toBe(
      "19:30 may look too slow. Among the quickest if you leave at 17:15: 103 min",
    );
    expect(build(evening({ 1170: 95 }, 80), old).line).toBe(
      "19:30 may look too slow. Quickest if you leave at 19:15: 80 min",
    );
    expect(build(morning({ 450: 85 }, 70), { chosen: 450 }).line).toBe(
      "07:30 may look too slow. Quickest if you arrive by 07:45: 70 min",
    );
    // Never suggest another doubtful time, however close it is.
    expect(build(evening({ 1155: 95, 1170: 96 }, 80), old).line).toContain(
      "Quickest if you leave at 19:00: 80 min",
    );
    // The best time is never slow, so one is left even when the rest are not.
    const far = COMMUTE_TIME_OPTIONS.morning.map((time) => 860 - time);
    expect(build(far, { chosen: 540 }).line).toBe(
      "09:00 may look too slow. Quickest if you arrive by 10:00: 260 min",
    );
    expect(build(far, { chosen: 600 }).line).toBe(
      "10:00 is among the quickest: 260 min",
    );
  });

  it("doesn't call every time the same when some have no journey", () => {
    expect(build(evening({ 1155: null, 1170: null }), { trip: "evening" }).line).toBe(
      "17:30 is among the quickest: 40 min",
    );
  });

  it("ignores differences too small to change plans for", () => {
    expect(build(morning({ 525: 36 })).line).toBe(
      "About the same whenever you travel: 36\u201340 min",
    );
    expect(build(morning({})).line).toBe(
      "About the same whenever you travel: 40 min",
    );
    expect(build(morning({ 525: 35 })).line).toContain("Quickest if");
  });

  it("says when the chosen time is already among the quickest", () => {
    expect(build(morning({ 480: 60 })).line).toBe(
      "09:00 is among the quickest: 40 min, against 60 min at 08:00",
    );
  });

  it("marks the chosen time and labels hours that leave room for it", () => {
    const { items, clocks } = build(morning({}), { chosen: 525 });
    expect(items.filter((li) => li.getAttribute("aria-current") === "true")).toEqual([items[5]]);
    expect(clocks.filter(Boolean)).toEqual(["08:00", "08:45", "10:00"]);
  });

  it("lists every time for screen readers, with heights from zero", () => {
    const { spoken, heights } = build(morning({ 450: 20, 465: null }));
    expect(spoken).toHaveLength(11);
    expect(spoken.slice(0, 3)).toEqual([
      "07:30: 20 min",
      "07:45: no time",
      "08:00: 40 min",
    ]);
    expect(heights.slice(0, 3)).toEqual([28, 0, 56]);
  });

  it("says why times are missing", () => {
    // With 40 minutes to travel, every train to arrive by 07:30 is known.
    expect(build(morning({ 450: null, 465: null })).note).toBe(
      "Minutes from door to door with no delays. No journey found for 07:30 and 07:45.",
    );
    expect(build(morning({ 450: null }, 70)).note).toContain(
      "The map's timetable starts at 06:00, so 07:30 may be missing or look too slow.",
    );
    // Older data stops at 21:00, which explains gaps that 22:30 does not.
    const gaps = evening({ 1155: null, 1170: null }, 80);
    const { note } = build(gaps, { trip: "evening", edgeMins: 1260 });
    expect(note).toContain(
      "The map's timetable ends at 21:00, so 19:15 and 19:30 may be missing or look too slow.",
    );
    expect(note).not.toContain("No journey found");
    expect(build(gaps, { trip: "evening" }).note).toBe(
      "Minutes from door to door with no delays. No journey found for 19:15 and 19:30.",
    );
    // A gap can hide a journey as long as the area's longest.
    const uneven = build(evening({ 1140: null, 990: 110 }, 80), {
      ...{ trip: "evening", edgeMins: 1260 },
    });
    expect(uneven.note).toContain("so 19:00 may be missing");
    expect(build(morning({ 540: null, 570: 30 })).line).toBe(
      "No time for 09:00. Quickest if you arrive by 09:30: 30 min",
    );
  });

  it("does not present a slow time beside the timetable's edge as a fact", () => {
    // A quicker train may leave before 06:00.
    const edge = build(morning({ 450: 85 }, 70));
    expect(edge.line).toBe("09:00 is among the quickest: 70 min");
    expect(edge.note).toContain("so 07:30 may be missing or look too slow.");
    // The same difference later on is real.
    const later = build(morning({ 510: 85 }, 70));
    expect(later.line).toContain("against 85 min at 08:30");
    expect(later.note).not.toContain("timetable");
    // Doubt a slow last time home only while the data stops at 21:00.
    const slow = evening({ 1170: 95 }, 80);
    const old = build(slow, { trip: "evening", edgeMins: 1260 });
    expect(old.line).toBe("17:30 is among the quickest: 80 min");
    expect(old.note).toContain("ends at 21:00, so 19:30 may be missing");
    const current = build(slow, { trip: "evening" });
    expect(current.line).toContain("against 95 min at 19:30");
    expect(current.note).not.toContain("timetable");
    // A quick time there needs no warning.
    expect(build(morning({ 450: 66 }, 70)).note).not.toContain("timetable");
  });

  it("says which commute it shows with two workplaces", () => {
    expect(build(morning({}), { twoWorkplaces: true }).note).toBe(
      "Minutes from door to door with no delays, for the longer of the two commutes.",
    );
  });

  it("starts when the ETL starts the weekday morning", async () => {
    const nodeFsModule = "node:fs";
    const { readFileSync } = (await import(nodeFsModule)) as {
      readFileSync(path: string, encoding: "utf8"): string;
    };
    const source = readFileSync("../etl/src/commute_etl/timetable.py", "utf8");
    const start = /WINDOW_WEEKDAY_AM, "weekday", (\d+) \* 60/.exec(source)![1];
    expect(TIMETABLE_START_MINS).toBe(Number(start) * 60);
  });
});
