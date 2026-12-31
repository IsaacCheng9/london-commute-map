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
  "Good+ means Ofsted rated the school Good or Outstanding. On its newer report cards, it means teaching got one of the top two grades, Strong standard or Exceptional. Expected+ counts all of those, plus schools whose teaching got the grade below, Expected standard. Outstanding means the top grade only, and leaves out some schools with older grades. It can be any type of state school unless the label names one, so check it suits your child's age. Special schools and pupil referral units aren't counted.";
const hospital =
  "The hospital may not have an A&E. Private hospitals, mental health sites and some outpatient centres aren't counted.";
const range = " Only places within 5 km in a straight line are shown.";
const gigabit =
  "Gigabit is the estimated share of homes and businesses that can get gigabit broadband, the fastest widely sold type.";

export const notes = {
  times:
    "Counted door to door, from leaving to arriving. To work, it is the shortest journey that arrives in the 30 minutes up to your chosen time. Home, it is the shortest that leaves work in the 30 minutes after it. It can be one that arrives earlier, or leaves work later, if that saves time. Scheduled assumes no delays. P50 is a typical weekday: half of journeys take this long or less. P90 is a bad weekday: about 1 journey in 10 takes longer. They have no time if such a day gets you to work over 45 minutes after your chosen time, or home over 90 minutes later than planned. The map leaves out trains that start late in the evening, so a later one may get you home. If you drive to the station, none of these times includes delays on the road.",
  reach:
    "How many areas (map hexagons) meet all your filters, and the area they cover. The percentage compares this with a weekday when everything runs on time.",
  commute:
    "Estimated door-to-door time. With two workplaces, it is the longer of the two commutes.",
  frequency:
    "How often counts trains or buses to the same stop, half an hour either side. If you change, it is for the one that costs most to miss, or runs least often if none costs over 10 minutes. Later if missed compares the arrival shown with the next best route.",
  fragility:
    "Fragility is how many minutes a bad day (P90) adds to the timetable.",
  rent: "Rent is estimated from Office for National Statistics figures, which can cover a wider area than this one. Actual rents vary from home to home.",
  rentTrend:
    "Borough rents show how private rents have changed across the whole borough, or district outside London, not just this area. They cover existing tenancies as well as new ones, so advertised rents can move faster. Some boroughs have few homes in the sample, so the one-year figure can jump around and the five-year one is a better guide. From the Office for National Statistics. Not available for the City of London.",
  price:
    "The sold price is the middle price of homes sold nearby, across all property types. Where few have sold, it covers a wider area.",
  tax: "Council tax is the yearly bill for a Band D home, spread over 12 months. Your bill depends on your home's band.",
  total:
    "The total is typical rent, or a saved flat's own rent in the comparison, plus council tax (Band D, or the band set for a saved flat) and travel for a month. If tax or travel isn't known, the total leaves it out and says so. Bills and other costs aren't included.",
  areaTotal:
    "Total cost is typical rent for the chosen bedrooms, council tax (Band D) and travel for a month. Travel uses the office days and railcard chosen under Monthly cost in an area's details. Bills and other costs aren't included. An area has no total if any part isn't known. A total marked 'Up to' leaves out a season ticket or weekly cap, so it will often be less. Map colours, limits and ranking use the figure shown.",
  travel:
    "Travel is the cheapest way for an adult to pay for this commute on the number of days shown, which you can change: pay as you go, a monthly Travelcard or bus pass, or a day return with some railcards. Pay as you go trains cost more if you touch in from 06:30 to 09:29 or 16:00 to 18:59, so your arrival and leaving times matter. Evening trips from further out that end in Zone 1 don't cost more. National Rail often costs more than the Tube, and using both on one trip can cost more again. A season ticket between two National Rail stations can be cheaper, but isn't included. From a station outside the fare zones, the price is usually for contactless there and back. 'Up to' means that a season ticket, and sometimes a weekly cap, isn't included, so you will often pay less. The note says if a day return may cost less too. The price is \u00a30 if the route shown is all walking or cycling. If you drive to the station, it includes parking once for each office day, but not petrol. With two workplaces, it adds both people's costs with the same days and railcard.",
  railcard:
    "With an Oyster card, most railcards take a third off train fares outside those peak times only, so they often save nothing on a normal commute. The Disabled Persons Railcard covers peak times too. Add the railcard to your Oyster card first, as the discount doesn't work with contactless. Most stations outside the fare zones don't take Oyster. On a direct National Rail train from Zone 5 or 6 into or across Zone 1, an Anytime Day Return bought with a 16-25, 26-30 or Veterans Railcard can cost less, even at peak times. HM Forces Railcards can't be used for commuting. Network, Two Together and Family & Friends railcards don't work on Oyster, and none of them cut bus fares or monthly tickets.",
  zone: "The zone is the Transport for London fare zone of your home station. 2/3 means it is on the boundary and counts as either zone. It is blank if the stop nearest home has no zone, such as a bus stop or pier, or if the longer commute is all walking or cycling.",
  crime:
    "Offences recorded by police each year for every 1,000 residents, such as violence, burglary and vehicle crime, but not shoplifting or drugs. The rate is also compared with areas in London. Places with many visitors can look worse. Likely ones are marked as a busy area.",
  best: "Best match ranks areas by shorter commute, cheaper rent and lower crime, where figures are available. Use Tune to change how much each one counts. Cheapest and Fastest rank by rent or commute first. Total cost ranks by rent, council tax (Band D) and travel together, and leaves out areas where any part isn't known. Each station appears once.",
  amenities:
    "Estimated walking times to the nearest supermarket, gym and sizeable park (at least two hectares, or about three football pitches).",
  school: "Estimated walking time. " + school + range,
  health:
    "Estimated walking times to the nearest NHS GP surgery and NHS hospital. " + hospital + range,
  services:
    "Estimated walking times. " + school + " GPs and hospitals are NHS ones only. " + hospital + range,
  broadband: gigabit,
  speed: " Mbps is the typical local download speed.",
  air: "Estimated yearly averages, where lower is better. NO\u2082 is nitrogen dioxide, a gas from sources such as traffic, and PM2.5 is fine particles. World Health Organization (WHO) guidelines are 10 for NO\u2082 and 5 for PM2.5. UK limits are 40 and 20, and England aims to cut PM2.5 to 10 by 2040.",
  no2:
    "NO\u2082 is nitrogen dioxide, a gas from sources such as traffic, where lower is better. The World Health Organization (WHO) guideline is 10 and the UK limit is 40.",
  lastTrain:
    "The latest you can leave work and still get home by train, with the walks and changes you allow, rounded down to 5 minutes. It skips a last journey that takes over 30 minutes longer than usual. It comes from one weeknight's timetable, Monday to Thursday. Engineering work can make the real last train earlier or later, so check before you travel. With Drive, it only counts stations you can walk home from, so check the last train to where your car is. Buses aren't counted, and night buses may run later.",
  saturdayHome:
    "Home from Soho is the door-to-door time of the shortest journey home that leaves between 23:30 and around midnight on a Saturday. It is always the timetabled time, because delays that late aren't known.",
};

/** Say why an area has no quick trip times. */
export const tripsStatusText = {
  timing: "Timing trips\u2026",
  failed: "Could not time trips",
} as const;

/** Say what each commute time means beside its label. */
export const hints = {
  scheduled: "no delays",
  p50: "typical day",
  p90: "bad day",
};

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
 * Say why an area has no P90 time, or no P50 either. The limits match those on late
 * journeys in the engine's raptor.rs.
 */
export function tooLateNote(noP50: boolean, homebound: boolean): string {
  const late = homebound
    ? "getting home over 90 minutes later than planned"
    : "reaching work over 45 minutes after your chosen time";
  const reason = noP50
    ? `P50 and P90 have no time because even a typical day means ${late}, or not at all.`
    : `P90 has no time because a bad day means ${late}, or not at all.`;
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

/** Explain the delay figures for every mode in a journey, naming each source once. */
export function lineNote(modes: readonly string[]): string {
  const operator = "operator's average across all its routes and times of day";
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
  return (
    "The estimated chance of a cancellation, and the delay on a bad day (about 1 trip in 10 is worse). Based on the " +
    [...new Set(scopes)].join(" or the ") +
    ", so your stretch may differ. Another route can reduce the delay to your journey."
  );
}

// Compare annual means in micrograms per cubic metre against these references.
// https://www.who.int/news/item/07-09-2022-who-releases-new-repository-of-resources-for-air-quality-management
// https://www.gov.uk/government/publications/air-pollution-in-the-uk-2025/methods-for-compliance-assessment-against-the-air-quality-standards-regulations-2010
// https://uk-air.defra.gov.uk/air-pollution/uk-policy-context.php
export function airReading(kind: "no2" | "pm25", value?: number): string | null {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return null;
  const fine = kind === "pm25";
  const rating = value > (fine ? 20 : 40) ? "Above UK limit"
    : fine && value > 10 ? "Above 2040 target"
    : value > (fine ? 5 : 10) ? "Above WHO guideline" : "Meets WHO guideline";
  return value.toFixed(1) + " \u00b5g/m\u00b3 (" + rating + ")";
}

let dismiss: (() => void) | undefined;

/** Keep the description available to screen readers even before focus. */
export function explain(
  label: HTMLElement,
  text: string,
  name = label.textContent,
): HTMLButtonElement {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "figure-info";
  button.setAttribute("aria-label", "Explain " + name);
  button.setAttribute("aria-description", text);
  // Name only roles that allow it, so they are not read as "P50 Explain P50".
  if (label.matches("h2, h3, th")) label.setAttribute("aria-label", label.textContent ?? "");
  label.append(button);
  attachTip(button, (tip) => {
    // Read it again, as some notes grow once their figures are known.
    const note = button.getAttribute("aria-description")!;
    tip.classList.toggle("figure-tip--long", note.includes("\n"));
    tip.setAttribute("role", "tooltip");
    tip.textContent = note;
    document.body.append(tip);
  });
  return button;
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
    // Close detached triggers when the panel redraws without a blur event.
    const observer = new MutationObserver(() => {
      if (!button.isConnected) close?.();
    });
    observer.observe(button.getRootNode(), { childList: true, subtree: true });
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
