// Time the built site in Chrome, on map data kept in memory.
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { extname, join } from "node:path";
import { gzipSync } from "node:zlib";
import { chromium } from "playwright-core";
import { median } from "./verdict.mjs";

const TYPES = {
  ".css": "text/css",
  ".html": "text/html",
  ".js": "text/javascript",
  ".wasm": "application/wasm",
};

const gzipCache = new WeakMap();

/** Return whether an Accept-Encoding header accepts gzip responses. */
export function acceptsGzip(header) {
  if (typeof header !== "string") return false;
  for (const part of header.split(",")) {
    const [coding, ...params] = part
      .split(";")
      .map((token) => token.trim().toLowerCase());
    if (coding !== "gzip" && coding !== "x-gzip") continue;
    let rejected = false;
    for (const param of params) {
      const eq = param.indexOf("=");
      if (eq === -1) {
        if (param === "q") {
          rejected = true;
          break;
        }
        continue;
      }
      if (param.slice(0, eq).trim() !== "q") continue;
      const raw = param.slice(eq + 1).trim();
      if (!/^(?:0(?:\.\d*)?|1(?:\.0*)?)$/.test(raw) || Number(raw) === 0) {
        rejected = true;
        break;
      }
    }
    if (!rejected) return true;
  }
  return false;
}

/** Return a cached gzipped copy of a buffer, or undefined if already gzipped. */
export function gzipBuffer(body) {
  if (!Buffer.isBuffer(body) && !(body instanceof Uint8Array)) return undefined;
  // Skip already-gzipped files (such as places.bin) to match production R2.
  if (body.length >= 2 && body[0] === 0x1f && body[1] === 0x8b) return undefined;
  let compressed = gzipCache.get(body);
  if (!compressed) {
    compressed = gzipSync(body);
    gzipCache.set(body, compressed);
  }
  return compressed;
}

/** Serve a built commit's site, with the map data under /data/. */
export async function serve(folder, readData) {
  const server = createServer(async ({ url, headers }, response) => {
    const path = url === "/" ? "/index.html" : url;
    try {
      const isData = path.startsWith("/data/");
      let body = isData
        ? await readData(path.slice("/data/".length))
        : await readFile(join(folder, "web/dist", path));
      const type = TYPES[extname(path)] ?? "application/octet-stream";
      // Production R2 sends data files gzipped, so the bench must too.
      const gzip =
        isData &&
        body &&
        acceptsGzip(headers["accept-encoding"]) &&
        gzipBuffer(body);
      if (gzip) body = gzip;
      const length = body ? { "content-length": body.length } : {};
      const coding = gzip ? { "content-encoding": "gzip" } : {};
      response
        .writeHead(body ? 200 : 404, {
          "content-type": type,
          ...coding,
          ...length,
        })
        .end(body);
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
function watch(poll) {
  // Open both versions straight on the map with the default commute limit.
  history.replaceState(null, "", "/?cutoff=60");
  const seen = {}; // How many messages of each type have arrived.
  const drawing = new Map();
  const drawnTimes = [];
  const MAX_DRAWN_TIMES = 256;
  const QUIET_MS = 80;
  const b = {
    seen,
    requests: 0,
    redraws: 0,
    drawnAt: 0,
    isochroneAt: -1,
    cornersAt: -1,
  };
  window.bench = b;
  let wake;
  const task = new MessageChannel();
  task.port1.onmessage = () => wake?.();

  window.Worker = class extends Worker {
    constructor(...args) {
      super(...args);
      this.addEventListener("message", ({ data }) => {
        const now = performance.now();
        seen[data.type] = (seen[data.type] ?? 0) + 1;
        b.engine ??= data.engineSource;
        if (data.type === "ISOCHRONE_RESULT") {
          b.firstIsochroneAt ??= now;
          b.isochroneAt = now;
        }
        if (data.type === "QUICK_TRIPS_RESULT") {
          b.quickTripsAt ??= now;
        }
        const sentAt = drawing.get(data.id);
        if (sentAt !== undefined) {
          drawing.delete(data.id);
          b.drawnAt = now;
          drawnTimes.push({ sentAt, replyAt: now });
          if (drawnTimes.length > MAX_DRAWN_TIMES) drawnTimes.shift();
        }
        // Look at the page once it has dealt with this message.
        task.port2.postMessage(0);
      });
    }
    postMessage(message, ...rest) {
      // Only the map's own messages name a map, and only new areas have corners.
      const isMap = "sourceMapId" in message;
      if ("corners" in message) {
        b.redraws++;
        b.cornersAt = performance.now();
      }
      // The map asks for a tile by its zoom.
      else if (!isMap && !("z" in message)) b.requests++;
      if (message.type === "<cancel>") drawing.delete(message.id);
      if (
        message.data?.source === "commute-hexes" &&
        message.id !== undefined
      ) {
        drawing.set(message.id, performance.now());
        // Sites from before the areas had their own tiles send them this way.
        if (message.type === "LD") b.redraws++;
      }
      return super.postMessage(message, ...rest);
    }
  };

  /** Wait for two animation frames so the canvas has painted the latest state. */
  const nextPaint = () =>
    new Promise((resolve) =>
      requestAnimationFrame(() =>
        requestAnimationFrame(() => resolve(performance.now())),
      ),
    );

  /** Wait until `check` passes and return the time, layout included. */
  b.until = async (check, wait = 100) => {
    const end = performance.now() + 20_000;
    while (!check()) {
      if (performance.now() > end) throw new Error(`Gave up on ${check}`);
      const delay = typeof wait === "function" ? wait() : wait;
      await new Promise((resolve) => {
        const timer = setTimeout(done, Math.max(1, delay));
        function done() {
          clearTimeout(timer);
          if (wake === done) wake = undefined;
          resolve();
        }
        wake = done;
      });
    }
    document.body.getBoundingClientRect();
    return performance.now();
  };
  /** Wait until the areas on the map are ready, and say when they painted. */
  b.drawn = async (start = Infinity, settle = poll, requireTile = false) => {
    const floor = start < Infinity ? start : 0;
    const firstDraw = () =>
      drawnTimes.find(
        ({ sentAt, replyAt }) => sentAt >= floor && replyAt >= floor,
      );
    if (settle) {
      // New colours need no message, so also time the frame that shows them.
      const frame = nextPaint();
      if (requireTile) await b.until(() => firstDraw() !== undefined);
      for (let at; at !== b.drawnAt || drawing.size > 0; ) {
        await b.until(() => drawing.size === 0);
        at = b.drawnAt;
        await new Promise((resolve) => setTimeout(resolve, QUIET_MS));
      }
      return start < Infinity ? Math.max(b.drawnAt, await frame) : b.drawnAt;
    }
    // Start a double rAF now for colour-only updates, which paint immediately
    // without triggering any commute-hexes tiles. If a tile reply arrives,
    // discard this and schedule a fresh double rAF after the reply instead.
    const entryFrame = nextPaint();
    const hasPendingBurst = () =>
      requireTile || drawing.size > 0 || b.cornersAt >= floor;
    const quietRemaining = () =>
      QUIET_MS -
      (performance.now() - Math.max(floor, b.drawnAt, b.isochroneAt));
    await b.until(
      () =>
        firstDraw() !== undefined ||
        (!hasPendingBurst() && quietRemaining() <= 0),
      () => (hasPendingBurst() ? 100 : Math.max(1, quietRemaining())),
    );
    return firstDraw() !== undefined ? await nextPaint() : await entryFrame;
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
  const firstMapDrawn = () =>
    page.evaluate(() =>
      window.bench.drawn(window.bench.firstIsochroneAt, undefined, true),
    );
  // Bus tiles arrive in a later burst, so wait for them to settle properly.
  const settled = () =>
    page.evaluate(() => window.bench.drawn(Infinity, true));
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
    await page.addInitScript(watch, process.env.BENCH_DRAWN_POLL === "1");
    await page.goto(`http://127.0.0.1:${server.address().port}/`);
    await until("engine");
    // The site shows made-up areas when it cannot read the data.
    if ((await state()).engine !== "wasm") return undefined;
    await until("seen.ISOCHRONE_RESULT");
    figures["First map"] = await firstMapDrawn();
    // Bus times arrive later, and draw the map a second time.
    await until("seen.ISOCHRONE_RESULT > 1");
    await settled();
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
