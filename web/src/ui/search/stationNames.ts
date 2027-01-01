/** Score how well what someone typed fits a station's or an office area's name. */

// Short forms and the words they stand for. 'St' can mean 'Saint' as well, so
// write both as 'street'.
const SHORT_FORMS = new Map([
  ["rd", "road"],
  ["st", "street"],
  ["saint", "street"],
  ["sq", "square"],
  ["ct", "court"],
  ["ln", "lane"],
  ["pk", "park"],
  ["gt", "great"],
  ["jct", "junction"],
  ["x", "cross"],
]);

// Words that people add to a station's name.
const EXTRA_WORDS =
  /\b(station|stn|tube|underground|overground|dlr|train|rail|railway)\b/g;

/** How well a name fits, from best to worst. */
export const FIT = {
  exact: 0,
  /** Whole words at the start, such as 'Clapham' for 'Clapham Common'. */
  firstWords: 1,
  /** Part of a word at the start, as if still typing. */
  unfinished: 2,
  laterWord: 3,
  inside: 4,
  misspelt: 5,
  /** All but a note in brackets, as in 'Hammersmith (H&C and Circle Lines)'. */
  misspeltWithoutNote: 6,
} as const;

export function normalizeQuery(text: string): string {
  return text
    .toLowerCase()
    .replace(/['.\u2019]/g, "")
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

/** What someone typed, as written and with short forms in full. */
export interface TypedName {
  readonly written: string;
  readonly simplified: string;
}

/** Write a name one way, without words such as 'station'. */
export function simplify(text: string): string {
  const words = normalizeQuery(text);
  return (words.replace(EXTRA_WORDS, " ").trim() || words)
    .split(/ +/)
    .map((word) => SHORT_FORMS.get(word) ?? word)
    .join(" ");
}

/**
 * Score a name against what was typed, or return Infinity if it can't fit. Try
 * both as written first, as 'St' could be the start of 'Station', and Bethnal
 * Green Rail isn't Bethnal Green.
 */
export function scoreName(query: TypedName, label: string): number {
  return Math.min(
    scoreText(query.written, normalizeQuery(label)),
    scoreText(query.simplified, simplify(label)) + 0.1,
  );
}

function scoreText(typed: string, name: string): number {
  if (name === typed || `london ${name}` === typed) return FIT.exact;
  if (name.startsWith(`${typed} `)) return FIT.firstWords;
  if (name.startsWith(typed)) return FIT.unfinished;
  if (name.includes(` ${typed}`)) return FIT.laterWord;
  return name.includes(typed) ? FIT.inside : Infinity;
}

/** Score a name that may have one slip in it. */
export function scoreMisspelling(
  { simplified: typed }: TypedName,
  label: string,
): number {
  // Too many short names are one letter apart.
  if (typed.length < 5) return Infinity;
  if (hasOneSlip(typed, simplify(label))) return FIT.misspelt;
  return hasOneSlip(typed, withoutNote(label))
    ? FIT.misspeltWithoutNote
    : Infinity;
}

const withoutNote = (label: string): string =>
  simplify(label.replace(/ \(.*/, ""));

/** Return whether one letter was added, missed, changed or swapped. */
function hasOneSlip(typed: string, name: string): boolean {
  let same = 0;
  while (same < typed.length && typed[same] === name[same]) same += 1;
  const a = typed.slice(same);
  const b = name.slice(same);
  return (
    a.slice(1) === b ||
    a === b.slice(1) ||
    a.slice(1) === b.slice(1) ||
    (a[0] === b[1] && a[1] === b[0] && a.slice(2) === b.slice(2))
  );
}
