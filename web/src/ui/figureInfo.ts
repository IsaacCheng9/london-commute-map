// Good+ follows the first available judgement in neighbourhood.py. On newer
// report cards that means Strong standard or Exceptional for teaching, and
// Expected+ adds Expected standard.
// https://www.gov.uk/guidance/understanding-ofsted-report-cards-and-grades
const school =
  "Good+ means Ofsted rated the school Good or Outstanding. On its newer report cards, it means teaching got one of the top two grades, Strong standard or Exceptional. Expected+ counts all of those, plus schools whose teaching got the grade below, Expected standard. Outstanding means the top grade only, and leaves out some schools with older grades. It can be any type of London state school unless the label names one, so check it suits your child's age.";
const gigabit =
  "Gigabit is the estimated share of homes and businesses that can get gigabit broadband, the fastest widely sold type.";

export const notes = {
  times:
    "Scheduled assumes no delays. P50 is a typical weekday: half of journeys take this long or less. P90 is a bad weekday: about 1 journey in 10 takes longer. Sat is the trip home late on Saturday night.",
  scheduled: "The weekday journey if everything runs on time.",
  p50: "A typical weekday. Half of journeys take this long or less.",
  p90: "A bad weekday. About 1 journey in 10 takes longer.",
  sat_late:
    "The timetabled trip home, leaving work late on Saturday night at the time shown.",
  reach:
    "How many map hexagons meet all your filters, and the area they cover. The percentage compares this with a weekday when everything runs on time.",
  commute:
    "Estimated door-to-door time. With two workplaces, it is the longer of the two commutes.",
  fragility:
    "Fragility is how many minutes a bad day (P90) adds to the timetable.",
  rent: "Estimated from Office for National Statistics figures, which can cover a wider area than this one. Actual rents vary from home to home.",
  rentTrend:
    "How private rents have changed across the whole borough, not just this area. It covers existing tenancies as well as new ones, so advertised rents can move faster. Some boroughs have few homes in the sample, so the one-year figure can jump around and the five-year one is a better guide. From the Office for National Statistics. Not available for the City of London or outside Greater London.",
  price:
    "The middle price of homes sold nearby, across all property types. Where few have sold, it covers a wider area.",
  tax: "The yearly bill for a Band D home, spread over 12 months. Your bill depends on your home's band.",
  total:
    "Typical rent, council tax (Band D) and travel for a month. If tax or travel isn't known, the total leaves it out and says so. Bills and other costs aren't included.",
  travel:
    "The cheapest way for an adult to pay for this commute on the number of days shown, which you can change: pay as you go at peak fares, or a monthly Travelcard or bus pass. National Rail often costs more than the Tube, and using both on one trip can cost more again. A season ticket between two National Rail stations can be cheaper, but isn't included. The price is \u00a30 if the route shown is all walking or cycling. With two workplaces, it adds both people's costs for the same number of days each.",
  zone: "The Transport for London fare zone of your home station. 2/3 means it is on the boundary and counts as either zone. It is blank if the stop nearest home has no zone, such as a bus stop or pier, or if the longer commute is all walking or cycling.",
  crime:
    "Offences recorded by police each year for every 1,000 residents, such as violence, burglary and vehicle crime, but not shoplifting or drugs. A higher percentile (pct) means more crime than elsewhere in London. Places with many visitors can look worse. Likely ones are marked Commercial or High-footfall.",
  best: "Best match ranks areas by shorter commute, cheaper rent and lower crime, where figures are available. Use Tune to change how much each one counts. Cheapest and Fastest rank by rent or commute first. Each station appears once.",
  amenities:
    "Estimated walking times to the nearest supermarket, gym and sizeable park (at least two hectares, or about three football pitches).",
  school: "Estimated walking time. " + school,
  health:
    "Estimated walking times to the nearest GP or similar clinic, and the nearest hospital, which may not have an A&E.",
  services:
    "Estimated walking times. " + school + " The hospital may not have an A&E.",
  trips:
    "Door-to-door times on a bad weekday, arriving at 09:00. About 1 journey in 10 takes longer.",
  broadband: gigabit,
  speed: " Mbps is the typical local download speed.",
  air: "Estimated yearly averages, where lower is better. NO\u2082 is nitrogen dioxide, a gas from sources such as traffic, and PM2.5 is fine particles. World Health Organization (WHO) guidelines are 10 for NO\u2082 and 5 for PM2.5. UK limits are 40 and 20, and England aims to cut PM2.5 to 10 by 2040.",
  no2:
    " NO\u2082 is nitrogen dioxide, a gas from sources such as traffic, where lower is better. The World Health Organization (WHO) guideline is 10 and the UK limit is 40.",
};

export function lineNote(mode: string): string {
  const scope =
    mode === "bus"
      ? "bus network"
      : mode === "national_rail"
        ? "operator's average across all its routes and times of day"
        : mode === "elizabeth" || mode === "overground"
          ? "whole line or the operator's average"
          : mode === "river_bus"
            ? "River Bus service"
            : "whole line";
  return (
    "The estimated chance of a cancellation, and the delay on a bad day (about 1 trip in 10 is worse). Based on the " +
    scope +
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
  let pinned = false;
  let close: (() => void) | undefined;
  let closing: ReturnType<typeof setTimeout> | undefined;

  // Allow time to move the pointer from the button onto the box.
  function leave() {
    clearTimeout(closing);
    if (close) closing = setTimeout(() => {
      if (!pinned && document.activeElement !== button) close?.();
    }, 200);
  }

  function show() {
    clearTimeout(closing);
    if (close) return;
    dismiss?.();
    const tip = document.createElement("div");
    tip.className = "figure-tip";
    tip.id = "figure-tip";
    button.setAttribute("aria-describedby", tip.id);
    tip.setAttribute("role", "tooltip");
    tip.textContent = text;
    tip.onpointerenter = () => clearTimeout(closing);
    tip.onpointerleave = leave;
    tip.onmousedown = (event) => event.preventDefault();
    document.body.append(tip);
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
    observer.observe(label.getRootNode(), { childList: true, subtree: true });
    close = dismiss = () => {
      clearTimeout(closing);
      observer.disconnect();
      events.abort();
      button.removeAttribute("aria-describedby");
      tip.remove();
      pinned = false;
      close = dismiss = undefined;
    };
    function position() {
      const r = button.getBoundingClientRect();
      const x = Math.min(innerWidth - tip.offsetWidth - 8, r.left + (r.width - tip.offsetWidth) / 2);
      const y = r.bottom + 5 + tip.offsetHeight <= innerHeight - 8 ? r.bottom + 5 : r.top - tip.offsetHeight - 5;
      tip.style.left = Math.max(8, x) + "px";
      tip.style.top = Math.max(8, Math.min(y, innerHeight - tip.offsetHeight - 8)) + "px";
    }
    position();
    window.addEventListener("resize", position, options);
    window.addEventListener("scroll", position, options);
    window.addEventListener("pointerdown", (event) => {
      if (event.target !== button && event.target !== tip) close?.();
    }, options);
    window.addEventListener("keydown", (event) => {
      if (event.key !== "Escape") return;
      event.stopImmediatePropagation();
      event.preventDefault();
      close?.();
    }, options);
  }
  button.onpointerenter = (event) => { if (event.pointerType !== "touch") show(); };
  button.onpointerleave = leave;
  button.onfocus = show;
  button.onblur = () => close?.();
  button.onclick = () => {
    if (pinned) return close?.();
    button.focus({ preventScroll: true });
    show();
    pinned = true;
  };
  return button;
}
