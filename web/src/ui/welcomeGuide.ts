import { COMMUTE_LEGEND_STOPS } from "../map/hexLayer";
import { MADE_BY_HTML } from "./madeBy";

export const WELCOME_SEEN_STORAGE_KEY = "lcm.welcomeSeen.v1";

export interface WelcomeExample {
  readonly label: string;
  readonly detail: string;
  readonly query: string;
  readonly opensTopAreas: boolean;
}

/** Example setups, written as URL queries so they reuse shared-link parsing. */
export const WELCOME_EXAMPLES: readonly WelcomeExample[] = [
  {
    label: "Work near Bank",
    detail: "Best areas within 45 minutes",
    query: "?cutoff=45&a=bank_monument",
    opensTopAreas: true,
  },
  {
    label: "Two workplaces",
    detail: "King's Cross and Canary Wharf, 45 minutes at most",
    query: "?cutoff=45&a=kings_cross&couple=1&b=canary_wharf",
    opensTopAreas: false,
  },
  {
    label: "Rent up to \u00a31,800",
    detail: "1-bed homes within 45 minutes of Victoria",
    query: "?cutoff=45&rent=1800&overlay=rent&a=victoria",
    opensTopAreas: false,
  },
];

/** Return whether the guide was closed before, or false if storage fails. */
export function hasSeenWelcome(): boolean {
  try {
    return window.localStorage.getItem(WELCOME_SEEN_STORAGE_KEY) !== null;
  } catch {
    return false;
  }
}

export function rememberWelcomeSeen(): void {
  try {
    window.localStorage.setItem(WELCOME_SEEN_STORAGE_KEY, "1");
  } catch {
    // Ignore blocked or full storage: the question only shows again.
  }
}

/** Draw ten journeys, filling those that take no longer than the time shown. */
function journeyDots(withinCount: number): string {
  const dots = "\u25cf".repeat(withinCount) + "\u25cb".repeat(10 - withinCount);
  return `<span class="welcome-guide__dots" aria-hidden="true">${dots}</span>`;
}

function guideHtml(): string {
  const gradient = COMMUTE_LEGEND_STOPS.map((stop) => stop.color).join(", ");
  const ticks = COMMUTE_LEGEND_STOPS.map(
    (stop) => `<span>${stop.label}</span>`,
  ).join("");
  const examples = WELCOME_EXAMPLES.map(
    (example) =>
      `<button type="button" class="welcome-guide__example"><strong>${example.label}</strong><span>${example.detail}</span></button>`,
  ).join("");
  return `
    <div class="welcome-guide__scroll">
      <p class="welcome-guide__name">London Commute Map</p>
      <h2 id="welcome-guide-title" tabindex="-1" autofocus>Where could you live?</h2>
      <p id="welcome-guide-lead">This map shows how long it takes to get to work from areas in and around London, including on bad days when services run late. It also shows rent and, where available, crime and other local details to help you decide where to live.</p>
      <div class="welcome-guide__columns">
        <div>
          <section>
            <h3>How to use it</h3>
            <ol>
              <li><strong>Choose your workplace.</strong> Search for it, pick a preset or drop a pin. If you see a Filters button, tap it for presets, pins and limits. If there are two of you, add a second workplace below the first and each area shows the longer commute.</li>
              <li><strong>Set a time limit and budget.</strong> Areas over either limit fade.</li>
              <li><strong>Click or tap an area.</strong> See the journey step by step, another station that is nearly as quick, another way to go if a line stops, rent and, where available, crime and council tax.</li>
              <li><strong>Compare areas.</strong> Put up to three side by side with Compare, or open Top areas for a ranked list.</li>
            </ol>
          </section>
          <section>
            <h3>Try an example</h3>
            <div>${examples}</div>
            <p>An example replaces your current settings. You can change anything afterwards.</p>
          </section>
        </div>
        <div>
          <section>
            <h3>How to read it</h3>
            <p>Colours show the door-to-door time. Blue is quickest and red is slowest. Grey areas have no route within your limits on changes or on getting to a station, or a bad day makes them too late to time. Once you set a budget, areas over it or without a rent figure go grey too.</p>
            <div class="legend-bar" style="background: linear-gradient(90deg, ${gradient})"></div>
            <div class="legend-labels">${ticks}</div>
            <dl>
              <dt>Typical day <small>P50</small></dt>
              <dd>Half of journeys take this long or less.${journeyDots(5)}</dd>
              <dt>Bad day <small>P90</small></dt>
              <dd>About 1 journey in 10 takes longer. The map shows this first.${journeyDots(9)}</dd>
            </dl>
            <p>You can also colour the map by rent, by delay risk (how many minutes a bad day adds to the timetable) or, where available, by crime, noise, air quality, green space and the walk to parks, schools, supermarkets and gyms. In the rent view, purple areas have no rent figure.</p>
          </section>
          <section>
            <h3>Where the numbers come from</h3>
            <ul>
              <li><strong>Journey times</strong> are estimates from walking times, simulated delays and published timetables for the Tube, Elizabeth line, Overground, DLR, National Rail, high-speed trains, trams, River Bus and buses. They do not change with today's disruption. If you choose to drive to the station, they leave out road traffic and whether the car park is full.</li>
              <li><strong>National Rail, Elizabeth line and Overground</strong> times, where shown, use Rail Delivery Group data converted by <a href="https://github.com/planarnetwork/gb-transit" target="_blank" rel="noopener noreferrer">gb-transit</a>.</li>
              <li><strong>Delays</strong> are averages, not each train's own record. They are for each line where TfL publishes them, such as the Tube and DLR. Other trains use averages for each train operator from the <a href="https://dataportal.orr.gov.uk/statistics/performance/passenger-rail-performance/" target="_blank" rel="noopener noreferrer">Office of Rail and Road</a>. Buses, trams and River Bus mostly use one estimate each.</li>
              <li><strong>Typical and bad days</strong> come from replaying each journey 50 or 100 times with those delays. When something goes wrong, a replay may use another station or train.</li>
              <li><strong>Rents</strong> are area estimates from official statistics, not live listings.</li>
              <li><strong>Crime</strong> is police-recorded crime per 1,000 residents. It covers offences such as violence, burglary and vehicle crime, but not shoplifting or drugs. Places with many visitors can look worse.</li>
              <li><strong>Parks, green space, shops, gyms, pubs, restaurants and caf\u00e9s</strong> come from OpenStreetMap, which misses some places. Broadband figures are from Ofcom.</li>
              <li><strong>Who lives nearby</strong> is from the March 2021 Census, so it may have changed.</li>
              <li><strong>Coverage varies.</strong> Some transport services and local details may be missing. If you see 'Demo mode', all the figures are made up.</li>
            </ul>
          </section>
        </div>
      </div>
    </div>
    <footer class="welcome-guide__footer">
      <small>${MADE_BY_HTML}</small>
      <button type="button" class="welcome-guide__open">Back to the map</button>
    </footer>`;
}

/** Explain the map in a modal dialog, and add the About button that opens it. */
export class WelcomeGuide {
  private readonly dialog = document.createElement("dialog");

  constructor(
    container: HTMLElement,
    onExample: (example: WelcomeExample) => void,
  ) {
    const aboutBtn = document.createElement("button");
    aboutBtn.type = "button";
    aboutBtn.className = "header-action-btn about-btn";
    aboutBtn.textContent = "About";
    aboutBtn.title = "About this map";
    aboutBtn.setAttribute("aria-haspopup", "dialog");
    aboutBtn.addEventListener("click", () => this.open());

    this.dialog.className = "welcome-guide";
    this.dialog.setAttribute("aria-labelledby", "welcome-guide-title");
    this.dialog.setAttribute("aria-describedby", "welcome-guide-lead");
    // Let browsers that support it close the guide on a click outside.
    this.dialog.setAttribute("closedby", "any");
    this.dialog.innerHTML = guideHtml();
    this.dialog
      .querySelector(".welcome-guide__open")!
      .addEventListener("click", () => this.dialog.close());
    this.dialog
      .querySelectorAll(".welcome-guide__example")
      .forEach((button, index) => {
        button.addEventListener("click", () => {
          this.dialog.close();
          onExample(WELCOME_EXAMPLES[index]!);
        });
      });
    // Cover every way of closing, including the Android back gesture.
    this.dialog.addEventListener("close", () => {
      window.removeEventListener("keydown", this.handleKeyDown, true);
      rememberWelcomeSeen();
    });
    container.append(aboutBtn, this.dialog);
  }

  /** Show the guide from the top. The browser traps and restores focus. */
  public open(): void {
    if (this.dialog.open) {
      return;
    }
    window.addEventListener("keydown", this.handleKeyDown, true);
    this.dialog.showModal();
    this.dialog.querySelector(".welcome-guide__scroll")!.scrollTop = 0;
  }

  // Capture Escape first so the panels behind the guide do not close as well.
  private readonly handleKeyDown = (event: KeyboardEvent): void => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopImmediatePropagation();
      this.dialog.close();
    }
  };
}
