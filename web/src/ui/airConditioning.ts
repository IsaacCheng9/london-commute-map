import type { HexExplanation, RouteLeg } from "../worker/types";
import { lineName, stationName } from "./crowding";
import type { TextFigure } from "./figure";

type Journeys = Pick<HexExplanation, "legs" | "pinBLegs">;
type Answer = "yes" | "some" | "no";

/**
 * Answers for a network whose routes use different trains. Use the first that
 * names a station the train calls at, or the last one, which names none.
 */
type RouteAnswers = readonly (readonly [Answer, readonly string[]])[];

/**
 * Whether passengers get air conditioning on each line's trains, for early
 * 2027. Answer "some" where the timetable can't tell which train will run.
 * Fans and air cooling don't count. The sources were read on 30 December 2026.
 *
 * Check again by 2027-03-31: which trains have air conditioning
 *
 * By then the first new Piccadilly line trains may be running, and more of the
 * DLR's, and Southeastern may have listed the trains in its December timetable.
 * Look at National Rail after each May and December timetable change.
 */
const TRAINS: Readonly<Record<string, Answer | RouteAnswers>> = {
  // S7 and S8 stock have it. The older Tube trains have ventilation fans.
  // https://foi.tfl.gov.uk/FOI-0237-2223/RS%20Info%20Sheets%204%20Edition.pdf
  "Circle line": "yes",
  "District line": "yes",
  "Hammersmith & City line": "yes",
  "Metropolitan line": "yes",
  "Bakerloo line": "no",
  "Central line": "no",
  "Jubilee line": "no",
  "Northern line": "no",
  "Victoria line": "no",
  "Waterloo & City line": "no",
  // The first new train, with air conditioning, is due by June 2027.
  // https://tfl.gov.uk/travel-information/improvements-and-projects/piccadilly-line-upgrade
  // https://www.railmagazine.com/news/new-piccadilly-line-trains-delayed-further
  "Piccadilly line": "no",
  // Class 345.
  // https://foi.tfl.gov.uk/FOI-0416-2223/Class%20345%20Data%20Sheet%20ver%203.pdf
  "Elizabeth line": "yes",
  // Classes 378 and 710, the only ones on the Overground.
  // https://foi.tfl.gov.uk/FOI-0117-2425/Class%20378%20Data%20Sheet.pdf
  // https://foi.tfl.gov.uk/FOI-0117-2425/Class%20710%20Stock%20Information%20Sheet.pdf
  // https://www.london.gov.uk/who-we-are/what-london-assembly-does/questions-mayor/find-an-answer/action-temperatures-deep-tube-lines
  Liberty: "yes",
  Lioness: "yes",
  Mildmay: "yes",
  Suffragette: "yes",
  Weaver: "yes",
  Windrush: "yes",
  // Only the new trains have it. They run between Stratford International and
  // Woolwich Arsenal, and may be every train there from 10 January 2027, so
  // check then whether that route can say yes. TfL's draft dates add Bank to
  // Lewisham from the same day and Bank to Woolwich Arsenal from October 2027,
  // but no trains to Beckton or through Bow Church before 2028. Leave Stratford
  // out of the list, because trains from Stratford International call there.
  // https://busandtrainuser.com/2025/10/09/new-dlr-trains-at-last/
  // https://www.britishtramsonline.co.uk/news/?p=65016
  // https://uk.news.yahoo.com/tfl-confirms-timeline-fleet-54-142445657.html
  DLR: [
    [
      "no",
      [
        ...["Tower Gateway", "Blackwall", "East India", "Royal Victoria"],
        ...["Custom House", "Prince Regent", "Royal Albert", "Beckton Park"],
        ...["Cyprus", "Gallions Reach", "Beckton"],
        ...["Pudding Mill Lane", "Bow Church", "Devons Road"],
        ...["Langdon Park", "All Saints"],
      ],
    ],
    ["some", []],
  ],
  // The newer Variobahn trams have it, but the older CR4000 ones don't.
  // https://www.railwaygazette.com/stadler-wins-london-tramlink-tram-order/36197.article
  // https://www.croydon-tramlink.co.uk/info/trams/onboard.shtml
  Tram: "some",
  // https://www.c2c-online.co.uk/our-network/onboard-experience/
  c2c: "yes",
  // Class 168 and Mark 5A trains have it. Chiltern says "air cooling" without
  // naming a train. Sources disagree about the Class 165, which shares most
  // routes: one says it has air conditioning and another only cooling.
  // https://www.chilternrailways.co.uk/service-quality-report-202526
  // https://www.ianvisits.co.uk/articles/chiltern-railways-unveils-first-refurbished-mark-5a-trains-ahead-of-2026-rollout-84723/
  // https://www.chilternrailways.co.uk/hotweather
  // https://railwaygazette.com/uk/chiltern-electrification-alternatives-studied/64119.article
  // https://www.railforums.co.uk/threads/air-con.126669/
  // https://www.chilternrailways.co.uk/sites/default/files/2026-09/Base%20May26%20WO%20Unit%20Diagrams_0.pdf
  Chiltern: "some",
  // Class 170.
  // https://sremg.org.uk/dmu/class170.shtml
  CrossCountry: "yes",
  // Class 360.
  // https://en.wikipedia.org/wiki/British_Rail_Class_360
  EMR: "yes",
  // Classes 379, 387, 700 and 717.
  // https://www.thameslinkrailway.com/terms-of-use/rail-passenger-rights-and-obligations
  "Gatwick Express": "yes",
  "Great Northern": "yes",
  Thameslink: "yes",
  // Classes 171, 377 and 387. That page says "many Southern trains", but the
  // last ones without it left in May 2023.
  // https://sremg.org.uk/dmu/class170.shtml (also covers the 171)
  // https://en.wikipedia.org/wiki/British_Rail_Class_377
  // https://en.wikipedia.org/wiki/Govia_Thameslink_Railway
  Southern: "yes",
  // Class 387 and InterCity trains on the main line have it. Class 165 trains
  // on the branches only have air cooling, according to a rail forum. Reading
  // West gets both.
  // https://www.gwr.com/freedom-of-information (which train runs each trip)
  // https://www.railwaygazette.com/passenger/gwr-finalises-thames-valley-emu-order/42618.article
  // https://www.railforums.co.uk/threads/class-165-air-conditioning.189902/
  "Great Western Railway": [
    [
      "no",
      [
        ...["Greenford", "South Greenford", "Castle Bar Park"],
        ...["Drayton Green", "West Ealing", "Windsor & Eton Central"],
        ...["Furze Platt", "Cookham", "Bourne End", "Marlow"],
        ...["Wargrave", "Shiplake", "Henley-on-Thames"],
        ...["Winnersh", "Wokingham", "Crowthorne", "Sandhurst"],
        ...["Blackwater", "Farnborough North", "North Camp", "Ash"],
        ...["Wanborough", "Guildford", "Shalford (Surrey)", "Chilworth"],
        ...["Gomshall", "Dorking West", "Dorking Deepdene", "Betchworth"],
        ...["Reigate", "Redhill", "Gatwick Airport"],
      ],
    ],
    ["yes", ["Paddington"]],
    ["some", ["Reading West"]],
    ["yes", []],
  ],
  // Classes 720, 745 and 755.
  // https://en.wikipedia.org/wiki/British_Rail_Class_720
  // https://en.wikipedia.org/wiki/British_Rail_Class_745
  // https://en.wikipedia.org/wiki/British_Rail_Class_755
  "Greater Anglia": "yes",
  // Class 387, as on the Great Western Railway.
  // https://www.gwr.com/freedom-of-information
  "Heathrow Express": "yes",
  // Classes 350 and 730.
  // https://news.siemens.co.uk/news/london-midland-completes-190m-investment
  // https://www.railengineer.co.uk/class-730-2-enters-service/
  "London Northwestern": "yes",
  // Classes 158, 159, 444, 450, 458 and 701. The last Class 455 trains, which
  // had none, ran in March 2026.
  // https://en.wikipedia.org/wiki/South_Western_Railway
  // https://en.wikipedia.org/wiki/British_Rail_Class_159
  // https://sremg.org.uk/emu/class444.shtml
  // https://en.wikipedia.org/wiki/British_Rail_Class_450
  // https://en.wikipedia.org/wiki/British_Rail_Class_458
  // https://en.wikipedia.org/wiki/British_Rail_Class_701
  "South Western Railway": "yes",
  // Classes 375, 377 and 707 have it, but not 376, 465 and 466. Its list of
  // the train on each trip from May to October 2026 has only the first kind
  // beyond Tunbridge Wells, Tonbridge and Otford, and from Strood towards
  // Maidstone West. It has only the second on the Bromley North branch and the
  // slow line through Penge East. The December list wasn't out yet.
  // https://www.southeasternrailway.co.uk/freedom-of-information
  // https://newsroom.southeasternrailway.co.uk/news/city-beam-fleet-complete
  // https://www.fromthemurkydepths.co.uk/2019/07/24/southeastern-services-to-be-significantly-cut-tomorrow-due-to-heat/
  Southeastern: [
    [
      "no",
      [
        ...["Bromley North", "Sundridge Park", "Penge East", "Kent House"],
        ...["Sydenham Hill", "West Dulwich"],
      ],
    ],
    [
      "yes",
      [
        ...["Frant", "Wadhurst", "Marden", "Paddock Wood", "Beltring"],
        ...["Yalding", "Wateringbury", "East Farleigh", "Maidstone West"],
        ...["Maidstone Barracks", "Aylesford", "New Hythe", "Snodland"],
        ...["Halling", "Cuxton", "Kemsing", "Borough Green & Wrotham"],
        ...["West Malling", "East Malling", "Barming", "Maidstone East"],
        ...["Bearsted", "Hollingbourne"],
      ],
    ],
    ["some", []],
  ],
  // Class 395.
  // https://en.wikipedia.org/wiki/British_Rail_Class_395
  "Southeastern High Speed": "yes",
};

export const airConditioningNote =
  "Some trains means the timetable can't say which will come. Fans and air cooling don't count as air conditioning.";

/** Look up a ride, or return undefined for one that the table leaves out. */
function findAnswer(leg: RouteLeg): Answer | undefined {
  const answers = TRAINS[lineName(leg)];
  if (typeof answers !== "object") return answers;
  const { routeName, fromStop, viaStops = [], toStop } = leg;
  const calls = [fromStop, ...viaStops, toStop].map(stationName);
  // The end of the route can tell trains apart before they reach it.
  calls.push(routeName.replace(/^.*? to /, ""));
  return answers.find(
    ([, stations]) =>
      stations.length === 0 || stations.some((name) => calls.includes(name)),
  )?.[0];
}

const WORDS = { yes: "yes", some: "some trains", no: "no" } as const;

/**
 * Say which trains in a journey, or in both, have air conditioning, as pairs
 * of an answer and the lines it is for. Leave the lines blank if one answer
 * covers every ride, and return nothing if none are known.
 */
export function describeAirConditioning({
  legs,
  pinBLegs = [],
}: Journeys): [answer: string, lines: string][] {
  const rides: { name: string; words: string; end: string }[] = [];
  let hasOthers = false;
  for (const leg of [...legs, ...pinBLegs]) {
    if (!leg.mode) continue;
    if (leg.mode === "bus" || leg.mode === "river_bus") {
      hasOthers = true;
      continue;
    }
    const line = lineName(leg);
    const answer = findAnswer(leg);
    rides.push({
      name: leg.mode === "overground" ? `${line} line` : line,
      words:
        leg.mode === "tram"
          ? "some trams"
          : answer
            ? WORDS[answer]
            : "not known",
      end: stationName(leg.toStop),
    });
  }
  const lines = new Map<string, Set<string>>();
  for (const { name, words, end } of rides) {
    // Tell apart two rides with one company, such as a branch and a main line.
    const isSplit = rides.some(
      (ride) => ride.name === name && ride.words !== words,
    );
    const label = isSplit ? `${name} to ${end}` : name;
    lines.set(words, (lines.get(words) ?? new Set()).add(label));
  }
  if ([...lines.keys()].every((words) => words === "not known")) return [];
  const isShared = lines.size === 1 && !hasOthers;
  return [...lines].map(([words, names], index) => [
    index === 0 ? words.charAt(0).toUpperCase() + words.slice(1) : words,
    isShared || words === "some trams"
      ? ""
      : ` on ${new Intl.ListFormat("en-GB").format(names)}`,
  ]);
}

/** Lead with one answer for the whole journey, then say which trains it is for. */
export function summariseAirConditioning(
  answers: ReturnType<typeof describeAirConditioning>,
): TextFigure {
  const [answer, lines] = answers[0]!;
  if (answers.length === 1) return { value: answer, sub: lines.trim() };
  const words = answers.map(([one]) => one.toLowerCase());
  const some = answers.find(([one]) => one.toLowerCase().startsWith("some"));
  return {
    // Two workplaces share this answer, so don't speak of one journey.
    value: words.includes("yes")
      ? "On some lines"
      : some
        ? some[0].charAt(0).toUpperCase() + some[0].slice(1)
        : "None known",
    sub: answers.map((one) => one.join("")).join(", "),
  };
}
