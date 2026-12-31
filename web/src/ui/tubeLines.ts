/** Tell the Underground lines apart, to give each its own colour. */
export const TUBE_LINE_SLUGS = [
  "bakerloo",
  "central",
  "circle",
  "district",
  "hammersmith-city",
  "jubilee",
  "metropolitan",
  "northern",
  "piccadilly",
  "victoria",
  "waterloo-city",
] as const;

export type TubeLineSlug = (typeof TUBE_LINE_SLUGS)[number];

const TUBE_LINE_PATTERNS: ReadonlyArray<readonly [TubeLineSlug, RegExp]> = [
  ["bakerloo", /^bakerloo\b/i],
  ["central", /^central\b/i],
  ["circle", /^circle\b/i],
  ["district", /^district\b/i],
  ["hammersmith-city", /^hammersmith\s*(?:&|and)\s*city\b/i],
  ["jubilee", /^jubilee\b/i],
  ["metropolitan", /^metropolitan\b/i],
  ["northern", /^northern\b/i],
  ["piccadilly", /^piccadilly\b/i],
  ["victoria", /^victoria\b/i],
  ["waterloo-city", /^waterloo\s*(?:&|and)\s*city\b/i],
];

/**
 * Match a London Underground line slug anchored at the start of a route name.
 * Start-anchoring avoids false matches on destination names such as
 * "Bakerloo line to Waterloo" or "District line to Victoria".
 */
export function getTubeLineSlug(routeName: string): TubeLineSlug | null {
  const trimmed = routeName.trim();
  for (const [slug, pattern] of TUBE_LINE_PATTERNS) {
    if (pattern.test(trimmed)) return slug;
  }
  return null;
}
