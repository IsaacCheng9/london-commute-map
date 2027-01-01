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

// People add these to a name, but they also tell Bank DLR from Bank.
const KIND_WORDS = /\b(tube|underground|overground|dlr|train|rail|railway)\b/g;

/** How well a name fits, from best to worst. */
export const FIT = {
  exact: 0,
  /** The same but for 'London' or a word such as 'tube'. */
  sameName: 1,
  start: 2,
  /** One slip away. */
  misspelt: 3,
  laterWord: 4,
  inside: 5,
} as const;

/** What someone typed, in each way that it is compared. */
export interface TypedName {
  readonly written: string;
  readonly inFull: string;
  readonly withoutKind: string;
}

export function normalizeQuery(text: string): string {
  return text
    .toLowerCase()
    .replace(/['.\u2019]/g, "")
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

/** Write a name one way, with its short forms in full. */
function writeInFull(text: string): string {
  return normalizeQuery(text)
    .split(" ")
    .map((word) => SHORT_FORMS.get(word) ?? word)
    .join(" ");
}

const dropKind = (name: string): string =>
  name.replace(KIND_WORDS, "").replace(/ +/g, " ").trim();

export function readTypedName(query: string): TypedName {
  const inFull = writeInFull(query.replace(/\s(station|stn)\s*$/i, ""));
  return {
    written: normalizeQuery(query),
    inFull,
    withoutKind: dropKind(inFull),
  };
}

/** Score a name against what was typed, or return Infinity if it can't fit. */
export function scoreName(typed: TypedName, label: string): number {
  const { written, inFull, withoutKind } = typed;
  const asLabelled = normalizeQuery(label);
  const name = writeInFull(label);
  if (asLabelled === written || name === inFull) return FIT.exact;
  const ownName = dropKind(name);
  if (ownName === withoutKind || `london ${ownName}` === withoutKind) {
    return FIT.sameName;
  }
  const withoutNote = dropKind(writeInFull(label.replace(/ \(.*/, "")));
  return Math.min(
    // 'St' could be the start of 'Station' as well as short for 'Street'.
    scorePart(written, asLabelled),
    withoutKind === written ? Infinity : scorePart(withoutKind, ownName),
    hasOneSlip(withoutKind, withoutNote) ? FIT.misspelt : Infinity,
  );
}

function scorePart(part: string, name: string): number {
  if (!part || !name.includes(part)) return Infinity;
  if (name.startsWith(part)) return FIT.start;
  return name.includes(` ${part}`) ? FIT.laterWord : FIT.inside;
}

/**
 * Return whether one letter was added, missed, changed or swapped. Few people
 * get the first letter wrong, and Pond Street isn't Bond Street. Too many
 * short names are one letter apart.
 */
function hasOneSlip(typed: string, name: string): boolean {
  if (typed.length < 5 || typed[0] !== name[0]) return false;
  let same = 1;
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
