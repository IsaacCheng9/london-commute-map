import { describe, expect, it } from "vitest";
import { compare, table } from "./verdict.mjs";

const judge = (name, before, after) => {
  const turns = (values) => values.map((value) => ({ [name]: value }));
  return compare(turns(before), turns(after))[0];
};

describe("comparing two versions", () => {
  it("fails a time that is clearly longer", () => {
    const row = judge("Later areas", [14, 13, 15], [230, 240, 250]);
    expect(row).toMatchObject({ was: 14, is: 240, failed: true });
    expect(row.note).toBe("+1614%");
  });

  it("passes a small rise, a few milliseconds, and anything faster", () => {
    expect(judge("First map", [1000], [1200]).failed).toBe(false);
    expect(judge("Later areas", [8], [16]).failed).toBe(false);
    expect(judge("First map", [1000], [300]).failed).toBe(false);
  });

  it("ignores one slow turn out of three", () => {
    const row = judge("First map", [1000, 1010, 990], [1000, 9000, 1020]);
    expect(row.failed).toBe(false);
  });

  it("judges engine times by their best turn and their share alone", () => {
    expect(judge("Engine: whole map", [0.1], [0.15]).failed).toBe(true);
    expect(judge("Engine: whole map", [1, 1], [9, 1]).failed).toBe(false);
  });

  it("allows more time for clicks while quick trips are timed", () => {
    const name = "Areas while quick trips are timed";
    expect(judge(name, [250], [490]).failed).toBe(false);
    expect(judge(name, [250], [1250]).failed).toBe(true);
  });

  it("shows more requests or redraws without failing them", () => {
    for (const before of [0, 5]) {
      const after = before + 9;
      const row = judge("First area: requests", [before], [after]);
      expect(row).toMatchObject({ failed: false, note: "+9" });
      expect(table([row])).toContain(`| ${before} | ${after} | +9 |`);
    }
  });

  it("passes what the older version could not do", () => {
    const note = "not in the older version";
    const error = "No button called P50";
    for (const missing of [error, undefined]) {
      const row = judge("First area", [missing], [30]);
      expect(row).toMatchObject({ failed: false, note });
    }
  });

  it("fails what it can no longer measure, and says why", () => {
    const row = judge("First area", [30], ["No button called P50"]);
    const note = "not measured: No button called P50";
    expect(row).toMatchObject({ failed: true, note });
  });

  it("fails when even one turn of the newer version gives up", () => {
    const error = "Gave up on the card";
    const row = judge("First area", [30, 30, 30], [30, error, 30]);
    expect(row).toMatchObject({ failed: true, note: `not measured: ${error}` });
    expect(judge("First area", [30, error, 30], [30, 30]).failed).toBe(false);
    expect(judge("First area", [30], [30, undefined]).note).toBe(
      "not measured: no figure",
    );
  });
});

it("marks failures in the table and leaves out counts that match", () => {
  const rows = [
    judge("First map", [1350.4], [2700]),
    judge("Engine: whole map", [0.5], [0.5]),
    judge("Later areas: redraws", [0], [0]),
    judge("First area", [30], ["No card"]),
  ];
  expect(table(rows).split("\n").slice(2)).toEqual([
    "| First map | 1350 ms | 2700 ms | **+100%** ❌ |",
    "| Engine: whole map | 0.5 ms | 0.5 ms | 0% |",
    "| First area | 30 ms | – | **not measured: No card** ❌ |",
  ]);
});
