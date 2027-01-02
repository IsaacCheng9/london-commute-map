// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createInitialAppState } from "../src/state/appState";
import { parseUrlState, serializeUrlState } from "../src/state/urlState";
import {
  WELCOME_EXAMPLES,
  addWelcomeGuide,
  type WelcomeExample,
} from "../src/ui/welcomeGuide";
import {
  BUS_WASM_NUM_DRAWS,
  DEFAULT_WASM_NUM_DRAWS,
} from "../src/worker/wasmEngine";

vi.mock("../src/map/mapController", () => ({
  CommuteMapController: class {
    constructor() {
      return new Proxy({}, { get: () => () => undefined });
    }
  },
}));

const el = <T extends HTMLElement>(selector: string) =>
  document.querySelector<T>(selector)!;
const guide = () =>
  el<HTMLDialogElement>(".welcome-guide:not(.opening-screen)");
const pressEscape = () =>
  document.body.dispatchEvent(
    new KeyboardEvent("keydown", {
      key: "Escape",
      bubbles: true,
      cancelable: true,
    }),
  );

beforeEach(() => {
  // Add the modal methods that jsdom leaves out of <dialog>.
  Object.assign(HTMLDialogElement.prototype, {
    showModal(this: HTMLDialogElement) {
      this.open = true;
    },
    close(this: HTMLDialogElement) {
      if (this.open) {
        this.open = false;
        this.dispatchEvent(new Event("close"));
      }
    },
  });
});

afterEach(() => {
  guide()?.close();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
  window.history.replaceState(null, "", "/");
});

describe("WelcomeGuide", () => {
  function mount(onExample: (example: WelcomeExample) => void = vi.fn()) {
    addWelcomeGuide(document.body, vi.fn(), onExample);
    el(".about-btn").click();
  }

  it("credits the developer beside the way back to the map", () => {
    mount();
    const credit = el(".welcome-guide__footer small");
    expect(credit.textContent).toBe("Developed by Isaac Cheng");
    expect(
      [...credit.querySelectorAll("a")].map((link) => [
        link.getAttribute("aria-label"),
        link.href,
        link.querySelectorAll(".credit__logo").length,
      ]),
    ).toEqual([
      ["Isaac Cheng on LinkedIn", "https://www.linkedin.com/in/isaaccheng9", 1],
      [
        "London Commute Map on GitHub",
        "https://github.com/IsaacCheng9/london-commute-map",
        1,
      ],
    ]);
  });

  it("names every kind of transport, as the filters don't", () => {
    mount();
    expect(guide().textContent).toContain(
      "the Tube, Elizabeth line, Overground, DLR, National Rail, high-speed trains, trams, River Bus and buses",
    );
  });

  it("labels the dialog and focuses its title first", () => {
    mount();
    const title = document.getElementById(
      guide().getAttribute("aria-labelledby")!,
    )!;
    expect(title.textContent).toBe("Where could you live?");
    expect(title.hasAttribute("autofocus")).toBe(true);
    expect(
      document.getElementById(guide().getAttribute("aria-describedby")!),
    ).not.toBeNull();
  });

  it("credits the rail timetable and calls its delays operator averages", () => {
    mount();
    const text = guide().textContent!;
    expect(text).toContain("Rail Delivery Group data converted by gb-transit");
    expect(text).toContain("averages for each train operator");
  });

  it("explains what delays rest on, as area details only point here", () => {
    mount();
    const text = guide().textContent!;
    expect(text).toContain("averages, not each train's own record");
    expect(text).toContain(
      "Buses, trams and River Bus each share one estimate, unless TfL publishes figures for them.",
    );
    expect(text).toContain(
      `${BUS_WASM_NUM_DRAWS} or ${DEFAULT_WASM_NUM_DRAWS} times`,
    );
  });

  it("has a part for each question, starting with what to do", () => {
    mount();
    const parts = [...guide().querySelectorAll("section")];
    expect(parts.map((part) => part.querySelector("h3")!.textContent)).toEqual([
      "How to use it",
      "Try an example",
      "Limitations",
      "How to read it",
      "Where the numbers come from",
    ]);
    expect(parts[0]!.textContent).toContain(
      "Compare areas. Put a few side by side with Compare, or open Top areas for a ranked list.",
    );
  });

  it("spells out the model's main limitations candidly without bare tildes", () => {
    mount();
    const limitations = [...guide().querySelectorAll("section")].find(
      (part) => part.querySelector("h3")?.textContent === "Limitations",
    )!;
    const text = limitations.textContent!;
    expect(limitations.querySelectorAll("li")).toHaveLength(6);
    expect(text).toContain("Timetables, not live conditions:");
    expect(text).toContain("road traffic");
    expect(text).toContain("assume each line or operator fails independently");
    expect(text).toContain("Typical streets, not doorsteps:");
    expect(text).toContain("about 350 m across");
    expect(text).toContain("hills or step-free access");
    expect(text).toContain("exclude utility bills");
    expect(text).toContain("Secondary checks use the timetable:");
    expect(text).toContain("March 2021 Census");
    expect(guide().textContent).not.toContain("~");
  });

  it("shows the map's colours in a bar", () => {
    mount();
    const { background } = guide().querySelector<HTMLElement>(".legend-bar")!
      .style;
    expect(background).toMatch(/^linear-gradient\(90deg, .+, .+\)$/);
  });

  it("says that grey areas can be too late to time", () => {
    mount();
    expect(guide().textContent).toContain("a bad day makes them too late to time");
  });

  it("reopens from About and remembers that it was closed", () => {
    addWelcomeGuide(document.body, vi.fn(), vi.fn());
    expect(guide()).toBeNull();
    el(".about-btn").click();
    expect(guide().open).toBe(true);
    el(".welcome-guide__open").click();
    expect(guide()).toBeNull();
  });

  it("closes on Escape without passing the key to other panels", () => {
    const otherPanel = vi.fn();
    window.addEventListener("keydown", otherPanel);
    mount();
    pressEscape();
    expect(guide()).toBeNull();
    expect(otherPanel).not.toHaveBeenCalled();
    pressEscape();
    expect(otherPanel).toHaveBeenCalledTimes(1);
    window.removeEventListener("keydown", otherPanel);
  });

  it("lets a press outside close it", () => {
    mount();
    expect(guide().getAttribute("closedby")).toBe("any");
  });

  it("closes before running the chosen example", () => {
    const onExample = vi.fn(() => expect(guide()).toBeNull());
    mount(onExample);
    document
      .querySelectorAll<HTMLButtonElement>(".welcome-guide__example")[1]!
      .click();
    expect(onExample).toHaveBeenCalledExactlyOnceWith(WELCOME_EXAMPLES[1]);
  });

  it("uses only valid settings in the examples", () => {
    for (const { query } of WELCOME_EXAMPLES) {
      const state = parseUrlState(query, createInitialAppState());
      const kept = new URLSearchParams(serializeUrlState(state));
      for (const [name, value] of new URLSearchParams(query)) {
        // Read workplaces from the state, as the URL leaves out defaults.
        const actual =
          name === "a"
            ? state.pinA.hubId
            : name === "b"
              ? state.pinB.hubId
              : kept.get(name);
        expect(actual, `${name} in ${query}`).toBe(value);
      }
    }
  });
});

describe("welcome guide on app start", () => {
  async function startApp(url: string): Promise<void> {
    vi.resetModules();
    window.history.replaceState(null, "", url);
    document.body.innerHTML =
      '<div id="map"></div><aside id="control-panel"></aside><aside id="inspector-card"></aside><aside id="shortlist-panel"></aside><aside id="comparison-panel"></aside>';
    vi.stubGlobal(
      "Worker",
      class extends EventTarget {
        postMessage() {}
      },
    );
    await import("../src/main");
  }

  afterEach(() => {
    window.dispatchEvent(new Event("pagehide"));
  });

  it("waits for About, even on a first visit", async () => {
    window.localStorage.clear();
    await startApp("/");
    expect(guide()).toBeNull();
    el(".opening-screen .home-link").click();
    el(".about-btn").click();
    expect(guide().open).toBe(true);
    expect(guide().textContent).not.toContain("Reopen this guide");
  });

  it("applies an example and opens Top areas when it asks for them", async () => {
    await startApp("/");
    el(".about-btn").click();
    el(".welcome-guide__example").click();
    expect(window.location.search).toBe("?cutoff=45&a=bank_monument");
    expect(el(".shortlist-toggle").getAttribute("aria-expanded")).toBe("true");
    expect(document.activeElement).toBe(el(".shortlist-drawer__close"));
  });

  it("closes Top areas when an example does not ask for it", async () => {
    await startApp("/");
    el(".shortlist-toggle").click();
    expect(el(".shortlist-toggle").getAttribute("aria-expanded")).toBe("true");
    el(".about-btn").click();
    document
      .querySelectorAll<HTMLButtonElement>(".welcome-guide__example")[1]!
      .click();
    expect(el(".shortlist-toggle").getAttribute("aria-expanded")).toBe("false");
  });
});
