import { describe, expect, it } from "vitest";
import { STEP_COLOURS } from "../src/map/figureScales";
import {
  BEYOND_CUTOFF_OPACITY,
  getHexFillColorExpression,
  NO_RENT_FILL,
  REACHABLE_OPACITY,
  RENT_EXCLUDED_FILL,
  UNREACHABLE_FILL,
} from "../src/map/hexLayer";

/** How each kind of sight changes red, green and blue light (Machado 2009). */
const SIGHTS = {
  normal: [1, 0, 0, 0, 1, 0, 0, 0, 1],
  "green-weak": [0.367, 0.861, -0.228, 0.28, 0.673, 0.047, -0.012, 0.043, 0.969],
  "red-weak": [0.152, 1.053, -0.205, 0.115, 0.786, 0.099, -0.004, -0.048, 1.052],
};
const PAPER = [0xf4, 0xf2, 0xec];
/** The faintest that the map draws an area within the time limit. */
const FAINTEST = Math.min(...Object.values(REACHABLE_OPACITY));

const rgb = (hex: string) =>
  [1, 3, 5].map((i) => Number.parseInt(hex.slice(i, i + 2), 16));

const measure = (a: readonly number[], b: readonly number[]) =>
  Math.hypot(...a.map((v, i) => v - b[i]!));

const multiply = (matrix: readonly number[], [x, y, z]: readonly number[]) =>
  [0, 3, 6].map(
    (i) => matrix[i]! * x! + matrix[i + 1]! * y! + matrix[i + 2]! * z!,
  );

/** Place a colour as seen on the map in OKLab, where distance is difference. */
function see(
  colour: readonly number[],
  opacity: number,
  sight: readonly number[],
): number[] {
  const light = PAPER.map((paper, i) => {
    const value = (colour[i]! * opacity + paper * (1 - opacity)) / 255;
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
    const seen = STEP_COLOURS.map((colour) => see(rgb(colour), FAINTEST, sight));
    // The second and fourth are 30 and 60 minutes, or good and poor.
    for (const [a, b] of [[0, 1], [1, 2], [2, 3], [3, 4], [1, 3]] as const) {
      // Green and orange were 0.045 apart when people couldn't tell them apart.
      expect(measure(seen[a]!, seen[b]!)).toBeGreaterThan(0.1);
    }
  });
});

describe("areas without a colour", () => {
  // The commute map blends the five steps, as the others do, and darker reds.
  const rules = getHexFillColorExpression("commute").at(-1) as unknown[];
  const stops = (rules.at(-1) as unknown[])
    .filter((v): v is string => typeof v === "string" && v.startsWith("#"))
    .map(rgb);
  const blend = stops.slice(1).flatMap((to, i) =>
    Array.from({ length: 21 }, (_, step) =>
      to.map((v, j) => (v * step + stops[i]![j]! * (20 - step)) / 20),
    ),
  );
  const full = Object.values(REACHABLE_OPACITY);
  const faded = Object.values(BEYOND_CUTOFF_OPACITY);

  it.each(Object.entries(SIGHTS))("stand out in %s sight", (_, sight) => {
    const draw = ({ color, opacity }: { color: string; opacity: number }) =>
      see(rgb(color), opacity, sight);
    const nearest = (seen: readonly number[], opacities: readonly number[]) =>
      Math.min(
        ...opacities.flatMap((opacity) =>
          blend.map((colour) => measure(see(colour, opacity, sight), seen)),
        ),
      );
    const noFigure = draw(NO_RENT_FILL);
    const noRoute = draw(UNREACHABLE_FILL);
    const outside = draw(RENT_EXCLUDED_FILL);

    // A darker purple was 0.006 from the blend between blue and green.
    expect(nearest(noFigure, [...full, ...faded])).toBeGreaterThan(0.07);
    expect(measure(noFigure, noRoute)).toBeGreaterThan(0.07);
    expect(measure(noFigure, outside)).toBeGreaterThan(0.07);
    // The greys are nearer, as some colours look grey to colour-blind people.
    // Faded ones can match 'no route', which only its dark outline sets apart.
    expect(nearest(outside, [...full, ...faded])).toBeGreaterThan(0.04);
    expect(nearest(noRoute, full)).toBeGreaterThan(0.04);
    expect(measure(noRoute, outside)).toBeGreaterThan(0.1);
  });
});
