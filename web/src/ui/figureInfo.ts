import {
  formatQuickTripMins,
  formatSaturdayTripMins,
  type ReliabilityMode,
} from "../worker/types";

// Good+ follows the first available judgement in neighbourhood.py. On newer
// report cards that means Strong standard or Exceptional for teaching, and
// Expected+ adds Expected standard.
// https://www.gov.uk/guidance/understanding-ofsted-report-cards-and-grades
const school =
  "Good+ means Good or Outstanding, or one of the top two grades for teaching on Ofsted's newer report cards. Expected+ adds the grade below. Outstanding is the top grade only, and misses some schools with older grades. It can be any mainstream state school unless the label names a type, so check it suits your child's age.";
const hospital =
  "The hospital may not have an A&E.";
const range = " Only places within 5 km in a straight line are shown.";
const gigabit =
  "Gigabit is the estimated share of homes and businesses that can get gigabit broadband, the fastest widely sold type.";

export const notes = {
  times:
    "Door to door. To work, it is the shortest journey that arrives in the 30 minutes up to your chosen time, or sooner if that is quicker. Home, it leaves in the 30 minutes after it, or later if that is quicker. Scheduled assumes no delays. On a typical weekday (P50), half of journeys take this long or less. On a bad one (P90), about 1 in 10 takes longer. They have no time if such a day gets you to work over 45 minutes after your chosen time, or home over 90 minutes later than planned. The map leaves out trains that start late in the evening, so a later one may get you home. Driving leaves out delays on the road.",
  reach:
    "How many areas (map hexagons) meet all your limits.",
  commute:
    "Estimated door-to-door time. With two workplaces, it is the longer of the two commutes.",
  frequency:
    "How often counts trains or buses to the same stop, half an hour either side, for the one that matters most to catch. Later if missed compares it with the next best route.",
  fragility:
    "Delay risk is how many minutes a bad day (P90) adds to the timetable.",
  rent:
    "Rent is estimated from Office for National Statistics figures, which can cover a wider area. Actual rents vary.",
  rentTrend:
    "Borough rents show how private rents have changed across the whole borough or district. They include existing tenancies, so advertised rents can move faster. The five-year figure is the better guide.",
  price:
    "The sold price is the middle price of all types of home sold nearby, or in a wider area where few have sold.",
  tax:
    "Council tax is for a Band D home. Your bill depends on your home's band.",
  total:
    "The total is rent, council tax and travel for a month, without bills. If tax or travel isn't known, it says so. A saved flat uses its own rent, and its own band if you set one.",
  areaTotal:
    "Typical rent for the chosen bedrooms, council tax (Band D) and travel for a month, without bills. An area has no total if any part isn't known. 'Up to' leaves out a season ticket or weekly cap, so it will often be less. Change the office days and railcard under Monthly cost in an area's details.",
  travel:
    "Travel is the cheapest way for an adult to pay on the days shown. Trains cost more if you touch in from 06:30 to 09:29 or 16:00 to 18:59, except on evening trips into Zone 1. A season ticket between two National Rail stations can be cheaper, but isn't included. 'Up to' means that a season ticket, and sometimes a weekly cap, is left out, so you will often pay less. Driving adds parking, but not petrol. Two workplaces add both people's costs.",
  railcard:
    "For pay as you go, most railcards only cut train fares outside those peak times, so they often save nothing on a commute. The Disabled Persons Railcard covers peak times too. Add yours to an Oyster card, as contactless gives no discount. Some also cut an Anytime Day Return at peak times, without Oyster, and the price then says so.",
  zone:
    "The zone is your home station's. 2/3 counts as either. It is blank if the nearest stop has none, such as a pier, or if you walk or cycle all the way.",
  crime:
    "Offences recorded by police each year for every 1,000 residents, such as violence and burglary, but not shoplifting or drugs. Places with many visitors, marked as a busy area, can look worse. The dot compares the rate with areas in London.",
  people:
    "Who lives nearby is from the March 2021 Census. That was during a lockdown, so some students and renters may have been counted elsewhere. Quiet areas count people up to about 900 metres away, and have no figures if there are still too few. Ages 15 to 19 and 50 to 64 aren't shown.",
  best:
    "Best match weighs shorter commutes, cheaper rent and lower crime. Use Tune to change how much each one counts. Anything you tick in the filters under What matters to you counts for 40%. Total cost adds rent, council tax and travel, and leaves out areas where any part isn't known. Each station appears once.",
  compared:
    "The dots compare each figure with the rest of the map, from green for the best fifth to red for the worst. Orange and red ones are diamonds. Figures that are good in themselves, such as a 10-minute walk, are never orange or red, and poor ones are never green. On a computer, hover over a dot for its exact place.",
  amenities:
    "Estimated walking times to the nearest supermarket, gym and sizeable park (at least two hectares, or about three football pitches).",
  green:
    "Green space is the share of land within 900 metres (about a 15-minute walk) that is public parks, woods or commons. Farmland and private gardens aren't counted.",
  shops:
    " Supermarkets are large chains such as Tesco and Lidl. Their small shops, such as Tesco Express, count as convenience stores.",
  driving:
    " Where driving saves at least 5 minutes, the time is for that instead. It is estimated from the distance, with 5 minutes to park and walk in.",
  goingOut:
    "Pubs (with bars), restaurants and caf\u00e9s are those within about a 15-minute walk. Counts of 10 or more are rounded, and OpenStreetMap misses some places.",
  school: "Estimated walking time. " + school + range,
  health:
    "Estimated walking times to the nearest NHS GP surgery and NHS hospital. " + hospital + range,
  services:
    "Estimated walking times. " + school + " GPs and hospitals are NHS ones only. " + hospital + range,
  broadband: gigabit,
  speeds:
    "Broadband shows the estimated share of homes and businesses that can get at least each speed. Gigabit is the fastest widely sold type.",
  median: " The median is the typical local download speed.",
  air:
    "Estimated yearly averages, where lower is better. NO\u2082 is a gas from sources such as traffic, and PM2.5 is fine particles. World Health Organization (WHO) guidelines are 10 for NO\u2082 and 5 for PM2.5. UK limits are 40 and 20, and England aims to cut PM2.5 to 10 by 2040.",
  no2:
    "NO\u2082 is nitrogen dioxide, a gas from sources such as traffic, where lower is better. The World Health Organization (WHO) guideline is 10 and the UK limit is 40.",
  lastTrain:
    "The latest you can leave work and still get home by train, rounded down to 5 minutes. It skips a last journey that takes over 30 minutes longer than usual. It comes from one weeknight's timetable, Monday to Thursday, and engineering work can change it, so check before you travel. With Drive, it only counts stations you can walk home from, so check the last train to where your car is. Buses aren't counted, and night buses may run later.",
  lastSaturdayTrain:
    "The last Saturday train comes from one ordinary Saturday's timetable, without night buses. With Drive, it only counts stations you can reach without a car. Engineering work is common at weekends, so check before you travel.",
  saturdayHome:
    "Home from Soho is the door-to-door time of the shortest journey home that leaves between 23:30 and around midnight on a Saturday. It is always the timetabled time, because delays that late aren't known.",
};

/** Say why an area has no quick trip times. */
export const tripsStatusText = {
  timing: "Timing trips\u2026",
  failed: "Could not time trips",
} as const;

/** Give a short or technical name beside each commute time's label. */
export const hints = {
  scheduled: "no delays",
  p50: "P50",
  p90: "P90",
};

/** End the map key's title with each kind of day, and say what it means. */
export const dayText = {
  scheduled: ["with no delays", "Times come from the timetable."],
  p50: ["on a typical day", "Half of journeys are quicker."],
  p90: ["on a bad day", "9 in 10 journeys are quicker."],
} as const;

/**
 * Say which view quick trips are shown in, when they are for and how to write
 * them, as these can differ from the commute times.
 */
export function describeTrips(
  chosen: ReliabilityMode,
  weekday: boolean | undefined,
): {
  mode: ReliabilityMode;
  hint: string;
  note: string;
  format: (mins: number | null) => string;
} {
  if (!weekday) {
    return {
      mode: "scheduled",
      hint: "Saturday by 14:00",
      note: "Door-to-door times on a Saturday with no delays, arriving by 14:00. They are always the timetabled times, because Saturday delays aren't known. The timetable starts at 12:00, so a trip of over 90 minutes may have a shorter one that starts earlier.",
      format: formatSaturdayTripMins,
    };
  }
  const times = {
    scheduled: "on a weekday with no delays, arriving at 09:00.",
    p50: "on a typical weekday, arriving at 09:00. Half of journeys take this long or less.",
    p90: "on a bad weekday, arriving at 09:00. About 1 journey in 10 takes longer.",
  }[chosen];
  return {
    mode: chosen,
    hint: "weekday by 09:00",
    note: `Door-to-door times ${times}`,
    format: formatQuickTripMins,
  };
}

/**
 * Say why an area has no bad-day time, or no typical one either. The limits
 * match those on late journeys in the engine's raptor.rs.
 */
export function tooLateNote(noP50: boolean, homebound: boolean): string {
  const late = homebound
    ? "getting home over 90 minutes later than planned"
    : "reaching work over 45 minutes after your chosen time";
  const reason = noP50
    ? `Typical day (P50) and bad day (P90) have no time because even a typical day means ${late}, or not at all.`
    : `Bad day (P90) has no time because it means ${late}, or not at all.`;
  return homebound
    ? `${reason} The map leaves out trains that start late in the evening, so a later one may get you home.`
    : reason;
}

/** Explain every figure under Monthly cost, with a paragraph for each. */
export const costNote = (hasRentTrend: boolean, hasRailcard: boolean) =>
  [
    notes.total,
    notes.rent,
    ...(hasRentTrend ? [notes.rentTrend] : []),
    ...[notes.tax, notes.travel],
    ...(hasRailcard ? [notes.railcard] : []),
    ...[notes.zone, notes.price],
  ].join("\n\n");

/** Say what the delay figures for every mode in a journey are averages of. */
export function lineNote(modes: readonly string[]): string {
  const operator = "whole operator at all times of day";
  const scopes = modes.flatMap((mode) =>
    mode === "bus"
      ? "bus network"
      : mode === "national_rail"
        ? operator
        : mode === "elizabeth" || mode === "overground"
          ? ["whole line", operator]
          : mode === "river_bus"
            ? "River Bus service"
            : "whole line",
  );
  if (scopes.length === 0) return "";
  return `Cancellations and delays are averages for the ${[...new Set(scopes)].join(" or the ")}, so your stretch may differ.`;
}

export const AIR_UNIT = "\u00b5g/m\u00b3";

// Compare annual means in micrograms per cubic metre against these references.
// https://www.who.int/news/item/07-09-2022-who-releases-new-repository-of-resources-for-air-quality-management
// https://www.gov.uk/government/publications/air-pollution-in-the-uk-2025/methods-for-compliance-assessment-against-the-air-quality-standards-regulations-2010
// https://uk-air.defra.gov.uk/air-pollution/uk-policy-context.php
export function rateAir(
  kind: "no2" | "pm25",
  value?: number,
): { readonly amount: string; readonly rating: string } | null {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return null;
  const fine = kind === "pm25";
  const rating = value > (fine ? 20 : 40) ? "Above UK limit"
    : fine && value > 10 ? "Above 2040 target"
    : value > (fine ? 5 : 10) ? "Above WHO guideline" : "Meets WHO guideline";
  return { amount: value.toFixed(1), rating };
}

export function airReading(kind: "no2" | "pm25", value?: number): string | null {
  const air = rateAir(kind, value);
  return air && `${air.amount} ${AIR_UNIT} (${air.rating})`;
}

let dismiss: (() => void) | undefined;

/** Close the box that is open, such as when its button is for a new area. */
export const closeTip = (): void => dismiss?.();

/** Keep the description available to screen readers even before focus. */
export const describeNote = (name: string, note: string) => ({
  "aria-label": "Explain " + name,
  "aria-description": note,
});

/** Open a button's own description as a note beside it. */
export function attachNote(button: HTMLButtonElement): void {
  attachTip(button, (tip) => {
    // Read it again, as some notes grow once their figures are known.
    const note = button.getAttribute("aria-description")!;
    tip.classList.toggle("figure-tip--long", note.includes("\n"));
    tip.setAttribute("role", "tooltip");
    tip.textContent = note;
    document.body.append(tip);
  });
}

/** Open a box beside a button on hover, focus or tap, one box at a time. */
export function attachTip(
  button: HTMLButtonElement,
  fillAndPlace: (tip: HTMLElement) => void,
): void {
  let pinned = false;
  let close: (() => void) | undefined;
  let closing: ReturnType<typeof setTimeout> | undefined;
  const tip = document.createElement("div");
  tip.className = "figure-tip";
  tip.id = "figure-tip";

  const holds = (target: EventTarget | null) =>
    target === button || (target instanceof Node && tip.contains(target));

  // Allow time to move the pointer from the button onto the box.
  function leave() {
    clearTimeout(closing);
    if (close) closing = setTimeout(() => {
      if (!pinned && !holds(document.activeElement)) close?.();
    }, 200);
  }

  function show() {
    clearTimeout(closing);
    if (close) return;
    dismiss?.();
    button.setAttribute("aria-describedby", tip.id);
    fillAndPlace(tip);
    if (tip.showPopover) {
      tip.popover = "manual";
      tip.showPopover();
    }
    const events = new AbortController();
    const options = { capture: true, signal: events.signal };
    // Stay beside the button when a redraw moves it, and close if it has gone,
    // as removing it doesn't always call blur.
    const observer = new MutationObserver(() => {
      if (button.isConnected) position();
      else close?.();
    });
    observer.observe(button.getRootNode(), {
      characterData: true,
      childList: true,
      subtree: true,
    });
    close = dismiss = () => {
      clearTimeout(closing);
      observer.disconnect();
      events.abort();
      button.removeAttribute("aria-describedby");
      pinned = false;
      close = dismiss = undefined;
      // Remove it last, because losing a focused link calls blur.
      tip.remove();
    };
    // A place's box has a link, so leave no gap that the pointer could cross
    // onto the figure below, which would open another place's box instead.
    const gap = tip.classList.contains("figure-tip--place") ? 0 : 5;
    function position() {
      const r = button.getBoundingClientRect();
      const x = Math.min(innerWidth - tip.offsetWidth - 8, r.left + (r.width - tip.offsetWidth) / 2);
      const below = r.bottom + gap;
      const y = below + tip.offsetHeight <= innerHeight - 8 ? below : r.top - tip.offsetHeight - gap;
      tip.style.left = Math.max(8, x) + "px";
      tip.style.top = Math.max(8, Math.min(y, innerHeight - tip.offsetHeight - 8)) + "px";
    }
    position();
    window.addEventListener("resize", position, options);
    window.addEventListener("scroll", position, options);
    window.addEventListener("pointerdown", (event) => {
      if (!holds(event.target)) close?.();
    }, options);
    window.addEventListener("keydown", (event) => {
      if (event.key !== "Escape") return;
      event.stopImmediatePropagation();
      event.preventDefault();
      // Keep the reader's place when a link in the box had the focus.
      if (tip.contains(document.activeElement)) button.focus({ preventScroll: true });
      close?.();
    }, options);
  }
  function blur(event: FocusEvent) {
    if (!holds(event.relatedTarget)) close?.();
  }
  tip.onpointerenter = () => clearTimeout(closing);
  tip.onpointerleave = leave;
  tip.onmousedown = (event) => event.preventDefault();
  tip.addEventListener("focusout", blur);
  button.onpointerenter = (event) => { if (event.pointerType !== "touch") show(); };
  button.onpointerleave = leave;
  button.onfocus = show;
  button.onblur = blur;
  button.onclick = () => {
    if (pinned) return close?.();
    button.focus({ preventScroll: true });
    show();
    pinned = true;
  };
}
