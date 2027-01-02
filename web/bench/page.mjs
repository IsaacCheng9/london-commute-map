// Time the built site in Chrome, on map data kept in memory.
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { extname, join } from "node:path";
import { chromium } from "playwright-core";
import { median } from "./verdict.mjs";

const TYPES = {
  ".css": "text/css",
  ".html": "text/html",
  ".js": "text/javascript",
  ".wasm": "application/wasm",
};

/** Serve a built commit's site, with the map data under /data/. */
export async function serve(folder, readData) {
  const server = createServer(async ({ url }, response) => {
    const path = url === "/" ? "/index.html" : url;
    try {
      const body = path.startsWith("/data/")
        ? await readData(path.slice("/data/".length))
        : await readFile(join(folder, "web/dist", path));
      const type = TYPES[extname(path)] ?? "application/octet-stream";
      response.writeHead(body ? 200 : 404, { "content-type": type }).end(body);
    } catch {
      response.writeHead(404).end();
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return server;
}

/** Open Chrome, drawing on the processor and cut off from every website. */
export const launch = () =>
  chromium.launch({
    channel: "chrome",
    args: [
      "--use-angle=swiftshader",
      "--enable-unsafe-swiftshader",
      "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
    ],
  });

/** Watch the page's messages to the engine and the map, from inside it. */
function watch() {
  // Open both versions straight on the map with the default commute limit.
  history.replaceState(null, "", "/?cutoff=60");
  const seen = {}; // How many messages of each type have arrived.
  const drawing = new Set();
  const b = { seen, requests: 0, redraws: 0, drawnAt: 0 };
  window.bench = b;
  let wake;
  const task = new MessageChannel();
  task.port1.onmessage = () => wake?.();

  window.Worker = class extends Worker {
    constructor(...args) {
      super(...args);
      this.addEventListener("message", ({ data }) => {
        seen[data.type] = (seen[data.type] ?? 0) + 1;
        b.engine ??= data.engineSource;
        if (data.type === "QUICK_TRIPS_RESULT") {
          b.quickTripsAt ??= performance.now();
        }
        if (drawing.delete(data.id)) b.drawnAt = performance.now();
        // Look at the page once it has dealt with this message.
        task.port2.postMessage(0);
      });
    }
    postMessage(message, ...rest) {
      // Only the map's own messages name a map, and only new areas have corners.
      const isMap = "sourceMapId" in message;
      if ("corners" in message) b.redraws++;
      // The map asks for a tile by its zoom.
      else if (!isMap && !("z" in message)) b.requests++;
      if (message.type === "<cancel>") drawing.delete(message.id);
      if (message.data?.source === "commute-hexes") {
        drawing.add(message.id);
        // Sites from before the areas had their own tiles send them this way.
        if (message.type === "LD") b.redraws++;
      }
      return super.postMessage(message, ...rest);
    }
  };

  /** Wait until `check` passes and return the time, layout included. */
  b.until = async (check) => {
    const end = performance.now() + 20_000;
    while (!check()) {
      if (performance.now() > end) throw new Error(`Gave up on ${check}`);
      await new Promise((resolve) => setTimeout((wake = resolve), 100));
    }
    document.body.getBoundingClientRect();
    return performance.now();
  };
  /** Wait until the areas on the map have stayed ready, and say since when. */
  b.drawn = async (start = Infinity) => {
    // New colours need no message, so also time the frame that shows them.
    const frame = new Promise((resolve) =>
      requestAnimationFrame(() =>
        requestAnimationFrame(() => resolve(performance.now())),
      ),
    );
    for (let at; at !== b.drawnAt || drawing.size > 0; ) {
      await b.until(() => drawing.size === 0);
      at = b.drawnAt;
      await new Promise((resolve) => setTimeout(resolve, 80));
    }
    return start < Infinity ? Math.max(b.drawnAt, await frame) : b.drawnAt;
  };

  // Each of these does one thing, and returns how long it took.
  b.click = async ([x, y]) => {
    const answers = seen.EXPLAIN_RESULT ?? 0;
    const card = document.querySelector("#inspector-card");
    const target = document.elementFromPoint(x, y);
    const start = performance.now();
    for (const type of ["mousedown", "mouseup", "click"]) {
      const at = { clientX: x, clientY: y, bubbles: true, view: window };
      target.dispatchEvent(new MouseEvent(type, at));
    }
    const end = await b.until(
      () =>
        seen.EXPLAIN_RESULT > answers &&
        card.getAttribute("aria-busy") !== "true" &&
        card.querySelector('[data-section="journey"]'),
    );
    return end - start;
  };
  /** Press the button with this name, or with one of these names. */
  b.press = async (label) => {
    const names = [label].flat();
    const buttons = [...document.querySelectorAll(".control-panel button")];
    const button = buttons.find((b) => names.includes(b.textContent.trim()));
    if (!button) throw new Error(`No button called ${names.join(" or ")}`);
    const answers = seen.ISOCHRONE_RESULT;
    const start = performance.now();
    button.click();
    await b.until(() => seen.ISOCHRONE_RESULT > answers);
    return (await b.drawn(start)) - start;
  };
  b.workplace = (name) => {
    // Older versions already show the hubs. Time only the choice on both.
    const field = '.control-panel input[aria-label="Workplace A"]';
    document.querySelector(field)?.click();
    return b.press(name);
  };
  b.slide = async (value) => {
    const slider = document.querySelector("#cutoff-slider");
    const start = performance.now();
    // Set the number so React still sees a change when it checks .value.
    slider.valueAsNumber = value;
    slider.dispatchEvent(new Event("input", { bubbles: true }));
    const end = await b.drawn(start);
    const label = slider.parentElement.querySelector(".slider-value");
    if (label.textContent !== `${value} mins`) {
      throw new Error(`Commute limit did not change to ${value} mins`);
    }
    return end - start;
  };
}

/**
 * Use the site once from a fresh start, and return the figures by name.
 *
 * Give the reason in place of what this version cannot do. Return nothing if
 * it cannot read the map data. To warm up, only wait for the map.
 */
export async function visit(browser, server, { warmUp = false } = {}) {
  const viewport = { width: 1280, height: 800 };
  const context = await browser.newContext({ viewport });
  const page = await context.newPage();
  const figures = {};
  const until = (check) =>
    page.evaluate(`window.bench.until(() => window.bench.${check})`);
  const state = () => page.evaluate(() => ({ ...window.bench }));
  const drawn = () => page.evaluate(() => window.bench.drawn());
  /** Time an action on each value, and count its requests and redraws. */
  const time = async (name, action, values, pick = median) => {
    const before = await state();
    try {
      const times = [];
      for (const value of values) {
        const run = ([action, value]) => window.bench[action](value);
        times.push(await page.evaluate(run, [action, value]));
      }
      figures[name] = pick(times);
    } catch (error) {
      figures[name] = error.message.split("\n")[0];
      return;
    }
    const after = await state();
    figures[`${name}: requests`] = after.requests - before.requests;
    figures[`${name}: redraws`] = after.redraws - before.redraws;
  };

  try {
    await page.addInitScript(watch);
    await page.goto(`http://127.0.0.1:${server.address().port}/`);
    await until("engine");
    // The site shows made-up areas when it cannot read the data.
    if ((await state()).engine !== "wasm") return undefined;
    await until("seen.ISOCHRONE_RESULT");
    figures["First map"] = await drawn();
    // Bus times arrive later, and draw the map a second time.
    await until("seen.ISOCHRONE_RESULT > 1");
    await drawn();
    if (warmUp) return figures;
    await page.waitForTimeout(300);

    const clickedAt = await page.evaluate(() => performance.now());
    await time("First area", "click", [[700, 400]]);
    // The first area starts the quick trips, so click again before they end.
    // Each wait is down to luck, so keep the longest. Keep every click well
    // inside the region clear of the details card and workplace pin, or
    // keepInView pans the map onto unmapped Thames gaps during later clicks.
    const early = [[740, 430], [600, 420], [700, 310], [540, 380]];
    const longest = (times) => Math.max(...times);
    await time("Areas while quick trips are timed", "click", early, longest);
    figures["All quick trips"] = await until("quickTripsAt").then(
      async () => (await state()).quickTripsAt - clickedAt,
      (error) => error.message.split("\n")[0],
    );
    const later = [[660, 460], [720, 370], [620, 290], [560, 450], [680, 420]];
    await time("Later areas", "click", later);
    const offices = ["Bank", "Victoria", "Canary Wharf"];
    await time("New workplace", "workplace", offices);
    // Older versions, which may be the ones compared, call these P50 and P90.
    const typical = ["Typical day", "P50"];
    const bad = ["Bad day", "P90"];
    await time("Switch the kind of day", "press", [typical, bad, typical]);
    // Start away from the default so all four moves change the limit.
    await time("Commute slider", "slide", [45, 50, 55, 60]);
    return figures;
  } finally {
    await context.close();
  }
}
