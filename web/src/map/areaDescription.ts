/** Say in one short sentence what stands out about an area. */
import {
  ASPECTS,
  ASPECT_KEYS,
  dropArticle,
  findArea,
  getWords,
  rankAspect,
  type Aspect,
  type Claim,
} from "./areaAspects";
import type { AreaFigures, CrimeSummary, SchoolKey } from "../worker/types";

// Mention an area's figure if it is in the best or worst fifth of the map.
// Round these as the ranks are, or one of exactly 0.2 would seem higher.
const BEST_FIFTH = Math.fround(0.8);
const WORST_FIFTH = Math.fround(0.2);
const MAX_CLAIMS = 3;

// The crime rank compares an area with London, which has more crime than the
// rest of the map. These are about the lowest and highest fifth of the map.
const LOW_CRIME_RANK = 10;
const HIGH_CRIME_RANK = 70;

type Said = Pick<Claim, "form"> & { readonly words: string };

const joinWords = (items: readonly string[], last: string): string =>
  [items.slice(0, -1).join(", "), ...items.slice(-1)]
    .filter(Boolean)
    .join(` ${last} `);

/** Join claims, saying what they share once: 'a park and a gym close by'. */
function joinClaims(claims: readonly Said[]): string {
  const pick = (form: Claim["form"]) =>
    claims.filter((claim) => claim.form === form).map(({ words }) => words);
  const near = joinWords(pick("near"), "and");
  const far = joinWords(pick("far"), "or");
  const none = joinWords(pick("none"), "or");
  const compared = joinWords(pick("compared"), "and");
  return joinWords(
    [
      // Put this first, or clean air could seem to be close by too.
      ...(near ? [`${near} close by`] : []),
      ...pick("plain"),
      ...(compared ? [`${compared} than most of the map`] : []),
      // Put this after the rest, or 'little' could seem to cover them too.
      ...pick("little").map((words) => `little ${words}`),
      ...(far ? [`a long walk to ${far}`] : []),
      ...(none ? [`no ${none} within 5 km`] : []),
    ],
    "and",
  );
}

/**
 * Describe an area by what stands out against the rest of the map, or return
 * an empty string if nothing does or nothing is known.
 */
export function describeArea(
  figures: AreaFigures,
  h3Index: string,
  school: SchoolKey,
  crime?: Pick<CrimeSummary, "percentileRank" | "highFootfall">,
): string {
  const area = findArea(figures, h3Index);
  if (area === undefined) return "";
  const good: Said[] = [];
  const bad: Said[] = [];
  let greenSide: Said[] | undefined;
  const crimeRank = crime?.percentileRank ?? 0;
  if (crimeRank >= HIGH_CRIME_RANK) {
    bad.push({
      form: "compared",
      // Visitors can make a busy area's rate look higher.
      words: crime!.highFootfall ? "a busy area with higher crime" : "higher crime",
    });
  }
  for (const key of ASPECT_KEYS) {
    const ranked = rankAspect(figures, key, school);
    const rank = ranked?.ranks[area] ?? NaN;
    if (Number.isNaN(rank)) continue;
    const aspect: Aspect = ASPECTS[key];
    const isGood = rank >= BEST_FIFTH;
    if (!isGood && rank > WORST_FIFTH) continue;
    const claim = isGood ? aspect.good : aspect.bad;
    const { moreIsBetter = false, tooFar, values } = ranked!;
    const value = values[area]!;
    // Being the best of a bad lot isn't enough to be good.
    const isTrue =
      isGood === moreIsBetter ? value >= claim.limit : value <= claim.limit;
    if (!isTrue) continue;
    const side = isGood ? good : bad;
    // Lots of green space and a park close by would say the same thing twice.
    if (key === "parks" && side === greenSide) continue;
    if (key === "green") greenSide = side;
    const words = getWords(claim, figures, school);
    if (value === tooFar) {
      bad.push({ form: "none", words: dropArticle(words) });
    } else {
      side.push({ form: claim.form, words });
    }
  }
  if (crimeRank > 0 && crimeRank <= LOW_CRIME_RANK) {
    good.push({ form: "compared", words: "lower crime" });
  }
  // Lean the way the area does, but always leave room for the other side, so
  // that no area sounds better than it is.
  const badRoom = Math.min(bad.length, good.length > bad.length ? 1 : 2);
  const goodShown = good.slice(0, MAX_CLAIMS - badRoom);
  const badShown = bad.slice(0, MAX_CLAIMS - goodShown.length);
  const text = [goodShown, badShown]
    .filter((claims) => claims.length > 0)
    .map(joinClaims)
    .join(", but ");
  // Say 'than most of the map' once, as it is then clear for both sides.
  const short = text.replace(/( than most of the map.*) than most of the map/, "$1");
  return short && short[0]!.toUpperCase() + short.slice(1);
}
