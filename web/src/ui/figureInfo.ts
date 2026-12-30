// Follow the first available judgement in neighbourhood.py, including legacy reports.
// https://www.gov.uk/guidance/understanding-ofsted-report-cards-and-grades
const school = "Good+ uses the first available Ofsted result for London state schools: curriculum and teaching (Strong standard or Exceptional), overall or education quality (Good or Outstanding), then ungraded (standards maintained, improved significantly or still Good or Outstanding).";
const health = "GP includes doctors and some clinics, and hospitals may lack A&E";
const broadband = "Gigabit estimates the share of premises that can get gigabit broadband, averaged across postcodes. Mbps shows the middle local download speed in megabits per second.";
const air = "Lower is better for estimated annual nitrogen dioxide (NO\u2082) and fine particles (PM2.5). World Health Organization (WHO) guidelines are 10 and 5, UK limits are 40 and 20 respectively, and England targets 10 for fine particles by 2040.";
const times = "Scheduled assumes on-time services and Sat shows the Saturday trip home leaving at the time shown. Half of weekday journeys take P50 or less and about one in ten takes longer than P90.";

export const notes = {
  times,
  scheduled: "The weekday journey if services run on time.",
  p50: "A typical weekday. Half of modelled journeys take this long or less.",
  p90: "A bad weekday. About one modelled journey in ten takes longer.",
  sat_late: "The scheduled trip home leaving work late on Saturday night at the time shown.",
  reach: "Hexes are map tiles that meet your time, rent and crime filters, with their estimated combined area. The percentage shows the change in tile count from the weekday timetable under the same filters (zero if none qualify on schedule).",
  commute: "Each hexagon shows the estimated door-to-door time, using the longer commute for two workplaces.",
  fragility: "Fragility shows extra minutes on a bad day (P90) compared with the weekday timetable.",
  rent: "Estimated monthly rent for the selected bedroom group, based on local figures from the Office for National Statistics. These can cover a wider area.",
  price: "The middle sold price across property types, using wider areas if local sales are sparse. The count and latest sale date describe the sample used.",
  tax: "The local annual charge for a Band D home divided by 12. Your property may be in another band.",
  total: "Estimated monthly cost including rent and one twelfth of Band D council tax, before household bills.",
  crime: "Yearly police-recorded offences per 1,000 residents include violence, burglary and vehicle crime but exclude shoplifting and drugs. Higher percentiles mean more crime relative to other London tiles, though visitors can inflate rates in busy areas.",
  best: "Best match favours shorter commutes, cheaper rents and lower crime where available. Higher weights give a factor more influence, with one result per station.",
  amenities: "Estimated walks to the nearest park of at least two hectares, supermarket and gym, allowing for detours.",
  school: "Estimated walk to the nearest qualifying school. " + school,
  health: "Estimated walks to the nearest sites. " + health + ".",
  services: "Estimated walks to the nearest sites (" + health + "). " + school,
  broadband,
  air,
  connection: "Gigabit estimates the share of premises with gigabit coverage and Mbps shows the middle download speed in megabits per second. NO\u2082 is estimated annual nitrogen dioxide in micrograms per cubic metre (lower is better, World Health Organization guideline 10, UK limit 40).",
};

export function lineNote(mode: string): string {
  const scope = mode === "bus" ? "bus network" : mode === "national_rail" ?
    "rail service" : mode === "river_bus" ? "River Bus service" : "whole line";
  return "Estimated cancellation chance and bad-day delay for one trip, based on the " + scope + ". About one trip in ten has a longer delay, but other routes can reduce your journey delay.";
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
export function explain(label: HTMLElement, text: string): HTMLButtonElement {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "figure-info";
  button.setAttribute("aria-label", "Explain " + label.textContent);
  button.setAttribute("aria-description", text);
  label.append(button);
  let pinned = false;
  let close: (() => void) | undefined;

  function show() {
    if (close) return;
    dismiss?.();
    const tip = document.createElement("div");
    tip.className = "figure-tip";
    tip.id = "figure-tip";
    button.setAttribute("aria-describedby", tip.id);
    tip.setAttribute("role", "tooltip");
    tip.textContent = text;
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
  button.onpointerleave = () => { if (!pinned && document.activeElement !== button) close?.(); };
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
