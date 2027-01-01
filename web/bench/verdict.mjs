// Decide whether one version is clearly slower than another.

export const median = (values) =>
  values.toSorted((a, b) => a - b)[Math.floor(values.length / 2)];
const best = (values) => Math.min(...values);

/**
 * How much more than before is too much: a share, and a least amount in the
 * figure's own unit. The first pattern in a figure's name decides. Set these
 * from comparing identical versions on a busy computer, where none failed.
 */
const LIMITS = [
  // Only show these. Features often add some, and the times show if they cost.
  [/requests|redraws/, { unit: "", share: Infinity, least: 0, pick: median }],
  [/download/, { unit: " KB", share: 0.2, least: 0, pick: median }],
  // Other work sometimes delays these a lot, so keep the best turn.
  [/quick trips/, { unit: " ms", share: 1, least: 100, pick: best }],
  [/^Engine/, { unit: " ms", share: 0.2, least: 0, pick: best }],
  [/./, { unit: " ms", share: 0.4, least: 15, pick: median }],
];

/**
 * Compare two versions, each given as a list of turns.
 *
 * A turn holds its figures by name, with the reason in place of each figure
 * that it could not measure. Return one row for each name.
 */
export function compare(before, after) {
  const names = [...before, ...after].flatMap(Object.keys);
  return [...new Set(names)].map((name) => {
    const [, limit] = LIMITS.find(([pattern]) => pattern.test(name));
    const read = (turns) => turns.map((turn) => turn[name]);
    const numbers = read(before).filter(Number.isFinite);
    const was = numbers.length > 0 ? limit.pick(numbers) : undefined;
    const row = { name, unit: limit.unit, was };
    // One turn that gives up is enough, as the others would hide it.
    const missing = read(after).filter((value) => !Number.isFinite(value));
    if (missing.length > 0) {
      const note = `not measured: ${missing[0] ?? "no figure"}`;
      return { ...row, is: undefined, failed: true, note };
    }
    row.is = limit.pick(read(after));
    if (!Number.isFinite(row.was)) {
      return { ...row, failed: false, note: "not in the older version" };
    }
    const extra = row.is - row.was;
    const failed = extra > row.was * limit.share && extra > limit.least;
    // Percentages of small counts mislead, and cannot start from nothing.
    const change = limit.unit ? Math.round((extra / row.was) * 100) : extra;
    const sign = change > 0 ? "+" : "";
    return { ...row, failed, note: sign + change + (limit.unit && "%") };
  });
}

/** Write the rows as a Markdown table, leaving out counts that match. */
export function table(rows) {
  const show = (value, unit) =>
    Number.isFinite(value) ? Number(value.toPrecision(3)) + unit : "–";
  return [
    "| What was measured | Before | After | Change |",
    "| --- | ---: | ---: | ---: |",
    ...rows
      .filter(({ unit, was, is }) => unit || was !== is)
      .map(({ name, unit, was, is, note, failed }) => {
        const change = failed ? `**${note}** ❌` : note;
        return `| ${name} | ${show(was, unit)} | ${show(is, unit)} | ${change} |`;
      }),
  ].join("\n");
}
