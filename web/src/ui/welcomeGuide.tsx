import type { ReactNode } from "react";
import { COMMUTE_LEGEND_STOPS } from "../map/hexLayer";
import { focusFirst, showDialog } from "./dialog";
import { MADE_BY_HTML } from "./madeBy";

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

const STEPS = [
  [
    "Choose your workplace.",
    "Click its box and type a station, postcode or address, or pick an office area or a point on the map. If you see a Filters button, tap it to find the box. If there are two of you, add a second workplace below the first and each area shows the longer commute.",
  ],
  [
    "Set a time limit and budget.",
    "Areas over either limit fade, and a line surrounds the ones that fit.",
  ],
  [
    "Click or tap an area.",
    "See the journey step by step, another station that is nearly as quick, another way to go if a line stops, rent and, where available, crime and council tax.",
  ],
  [
    "Compare areas.",
    "Put a few side by side with Compare, or open Top areas for a ranked list.",
  ],
] as const;

/** Name each kind of day, and how many journeys in ten it covers. */
const DAYS = [
  ["Typical day", "P50", "Half of journeys take this long or less.", 5],
  [
    "Bad day",
    "P90",
    "About 1 journey in 10 takes longer. The map shows this first.",
    9,
  ],
] as const;

function HowToUse() {
  return (
    <section>
      <h3>How to use it</h3>
      <ol>
        {STEPS.map(([step, detail]) => (
          <li key={step}>
            <strong>{step}</strong> {detail}
          </li>
        ))}
      </ol>
    </section>
  );
}

interface ExamplesProps {
  readonly onPick: (example: WelcomeExample) => void;
}

function Examples({ onPick }: ExamplesProps) {
  return (
    <section>
      <h3>Try an example</h3>
      <div>
        {WELCOME_EXAMPLES.map((example) => (
          <button
            key={example.label}
            type="button"
            className="welcome-guide__example"
            onClick={() => onPick(example)}
          >
            <strong>{example.label}</strong>
            <span>{example.detail}</span>
          </button>
        ))}
      </div>
      <p>
        An example replaces your current settings. You can change anything
        afterwards.
      </p>
    </section>
  );
}

function HowToRead() {
  const gradient = COMMUTE_LEGEND_STOPS.map(({ color }) => color).join(", ");
  return (
    <section>
      <h3>How to read it</h3>
      <p>
        Colours show the door-to-door time. Blue is quickest and red is slowest.
        Grey areas have no route within your limits on changes or on getting to
        a station, or a bad day makes them too late to time.
      </p>
      <div
        className="legend-bar"
        style={{ background: `linear-gradient(90deg, ${gradient})` }}
      />
      <div className="legend-labels">
        {COMMUTE_LEGEND_STOPS.map(({ label }) => (
          <span key={label}>{label}</span>
        ))}
      </div>
      <dl>
        {DAYS.flatMap(([day, code, meaning, count]) => [
          <dt key={day}>
            {day} <small>{code}</small>
          </dt>,
          <dd key={code}>
            {meaning}
            <span className="welcome-guide__dots" aria-hidden>
              {"\u25cf".repeat(count) + "\u25cb".repeat(10 - count)}
            </span>
          </dd>,
        ])}
      </dl>
      <p>
        You can also colour the map by rent, by delay risk (how many minutes a
        bad day adds to the timetable) or, where available, by crime, noise, air
        quality, green space and the walk to parks, schools, supermarkets and
        gyms. Pale purple areas have no figure for that view, and don't fade
        outside your limits.
      </p>
    </section>
  );
}

interface OutsideLinkProps {
  readonly href: string;
  readonly children: ReactNode;
}

function OutsideLink({ href, children }: OutsideLinkProps) {
  return (
    <a href={href} target="_blank" rel="noopener noreferrer">
      {children}
    </a>
  );
}

function Sources() {
  return (
    <section>
      <h3>Where the numbers come from</h3>
      <ul>
        <li>
          <strong>Journey times</strong> are estimates from walking times,
          simulated delays and published timetables for the Tube, Elizabeth
          line, Overground, DLR, National Rail, high-speed trains, trams, River
          Bus and buses. They do not change with today's disruption. If you
          choose to drive to the station, they leave out road traffic and
          whether the car park is full.
        </li>
        <li>
          <strong>National Rail, Elizabeth line and Overground</strong> times,
          where shown, use Rail Delivery Group data converted by{" "}
          <OutsideLink href="https://github.com/planarnetwork/gb-transit">
            gb-transit
          </OutsideLink>
          .
        </li>
        <li>
          <strong>Delays</strong> are averages, not each train's own record.
          They are for each line where TfL publishes them, such as the Tube and
          DLR. Other trains use averages for each train operator from the{" "}
          <OutsideLink href="https://dataportal.orr.gov.uk/statistics/performance/passenger-rail-performance/">
            Office of Rail and Road
          </OutsideLink>
          . Buses, trams and River Bus each share one estimate, unless TfL
          publishes figures for them.
        </li>
        <li>
          <strong>Typical and bad days</strong> come from replaying each journey
          50 or 100 times with those delays. When something goes wrong, a replay
          may use another station or train.
        </li>
        <li>
          <strong>Rents</strong> are area estimates from official statistics,
          not live listings.
        </li>
        <li>
          <strong>Crime</strong> is police-recorded crime per 1,000 residents.
          It covers offences such as violence, burglary and vehicle crime, but
          not shoplifting or drugs. Places with many visitors can look worse.
        </li>
        <li>
          <strong>
            {
              "Parks, green space, shops, gyms, pubs, restaurants and caf\u00e9s"
            }
          </strong>{" "}
          come from OpenStreetMap, which misses some places. Broadband figures
          are from Ofcom.
        </li>
        <li>
          <strong>Who lives nearby</strong> is from the March 2021 Census, so it
          may have changed.
        </li>
        <li>
          <strong>Coverage varies.</strong> Some transport services and local
          details may be missing. If you see 'Made-up figures', none of them
          are real.
        </li>
      </ul>
    </section>
  );
}

interface GuideProps extends ExamplesProps {
  readonly onClose: () => void;
}

function Guide({ onPick, onClose }: GuideProps) {
  return (
    <>
      <div className="welcome-guide__scroll">
        <p className="welcome-guide__name">London Commute Map</p>
        <h2 id="welcome-guide-title" tabIndex={-1} ref={focusFirst}>
          Where could you live?
        </h2>
        <p id="welcome-guide-lead">
          This map shows how long it takes to get to work from areas in and
          around London, including on bad days when services run late. It also
          shows rent and, where available, crime and other local details to help
          you decide where to live.
        </p>
        <div className="welcome-guide__columns">
          <div>
            <HowToUse />
            <Examples onPick={onPick} />
          </div>
          <div>
            <HowToRead />
            <Sources />
          </div>
        </div>
      </div>
      <footer className="welcome-guide__footer">
        {/* Share the map's own credit, which only takes HTML. */}
        <small dangerouslySetInnerHTML={{ __html: MADE_BY_HTML }} />
        <button type="button" className="welcome-guide__open" onClick={onClose}>
          Back to the map
        </button>
      </footer>
    </>
  );
}

/**
 * Add the About button, which explains the map in a modal dialog. Return ways
 * to open and close it too.
 */
export function addWelcomeGuide(
  container: HTMLElement,
  onToggle: () => void,
  onExample: (example: WelcomeExample) => void,
): { isOpen: () => boolean; toggle: (open: boolean) => void } {
  let dialog: HTMLDialogElement | undefined;
  const isOpen = () => dialog?.open ?? false;
  const close = () => dialog?.close();
  const aboutBtn = document.createElement("button");
  aboutBtn.type = "button";
  aboutBtn.className = "header-action-btn about-btn";
  aboutBtn.textContent = "About";
  aboutBtn.title = "About this map";
  aboutBtn.setAttribute("aria-haspopup", "dialog");
  aboutBtn.addEventListener("click", () => {
    ({ dialog } = showDialog(
      container,
      {
        className: "welcome-guide",
        labelledBy: "welcome-guide-title",
        describedBy: "welcome-guide-lead",
        closesOutside: true,
        onClose: onToggle,
      },
      <Guide
        onClose={close}
        onPick={(example) => {
          close();
          onExample(example);
        }}
      />,
    ));
    onToggle();
  });
  container.append(aboutBtn);
  return {
    isOpen,
    toggle(open) {
      if (!open) close();
      else if (!isOpen()) aboutBtn.click();
    },
  };
}
