import { describe, expect, it } from "vitest";
import { STEP_COLOURS } from "../src/map/figureScales";

/** How each kind of sight changes red, green and blue light (Machado 2009). */
const SIGHTS = {
  normal: [1, 0, 0, 0, 1, 0, 0, 0, 1],
  "green-weak": [0.367, 0.861, -0.228, 0.28, 0.673, 0.047, -0.012, 0.043, 0.969],
  "red-weak": [0.152, 1.053, -0.205, 0.115, 0.786, 0.099, -0.004, -0.048, 1.052],
};
const PAPER = [0xf4, 0xf2, 0xec];
/** The faintest that the map draws an area within the time limit. */
const OPACITY = 0.74;

const multiply = (matrix: readonly number[], [x, y, z]: readonly number[]) =>
  [0, 3, 6].map(
    (i) => matrix[i]! * x! + matrix[i + 1]! * y! + matrix[i + 2]! * z!,
  );

/** Place a colour as seen on the map in OKLab, where distance is difference. */
function see(hex: string, sight: readonly number[]): number[] {
  const light = PAPER.map((paper, i) => {
    const ink = Number.parseInt(hex.slice(1 + i * 2, 3 + i * 2), 16);
    const value = (ink * OPACITY + paper * (1 - OPACITY)) / 255;
    return ((value + 0.055) / 1.055) ** 2.4;
  });
  const seen = multiply(sight, light).map((value) => Math.max(0, value));
  const cones = multiply(
    [0.4122, 0.5363, 0.0514, 0.2119, 0.6807, 0.1074, 0.0883, 0.2817, 0.63],
    seen,
  ).map(Math.cbrt);
  return multiply(
    [0.2105, 0.7936, -0.0041, 1.978, -2.4286, 0.4506, 0.0259, 0.7828, -0.8087],
    cones,
  );
}

describe("STEP_COLOURS", () => {
  it.each(Object.entries(SIGHTS))("stay apart in %s sight", (_, sight) => {
    const seen = STEP_COLOURS.map((colour) => see(colour, sight));
    // The second and fourth are 30 and 60 minutes, or good and poor.
    for (const [a, b] of [[0, 1], [1, 2], [2, 3], [3, 4], [1, 3]] as const) {
      // Green and orange were 0.045 apart when people couldn't tell them apart.
      const difference = seen[a]!.map((v, i) => v - seen[b]![i]!);
      expect(Math.hypot(...difference)).toBeGreaterThan(0.1);
    }
  });
});
