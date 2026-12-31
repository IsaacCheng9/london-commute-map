import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, mock, test } from "node:test";
import worker, { isCommute } from "./worker.mjs";

const KEY = "secret-tfl-key";
let stored;
let logged;

// Drop the comments' lines to read the settings as JSON.
const CONFIG = JSON.parse(
  readFileSync(new URL("wrangler.jsonc", import.meta.url), "utf8")
    .replace(/^ *\/\/.*$/gm, "")
    .replace(/,(\s*[}\]])/g, "$1"),
);
const CRONS = CONFIG.triggers.crons;

/** Run every timer once, with `answer` standing in for TfL. */
async function record(answer, { time = "2027-01-04T07:30:00Z", put } = {}) {
  mock.method(globalThis, "fetch", async (url) => answer(new URL(url)));
  const RECORDINGS = {
    put: put ?? (async (key, body) => stored.set(key, new TextDecoder().decode(body))),
  };
  const env = { TFL_APP_KEY: KEY, RECORDINGS };
  for (const cron of CRONS) {
    await worker.scheduled({ cron, scheduledTime: Date.parse(time) }, env);
  }
  return globalThis.fetch.mock.callCount();
}

beforeEach(() => {
  stored = new Map();
  logged = [];
  for (const level of ["log", "warn", "error"]) {
    mock.method(console, level, (...parts) => logged.push(parts.join(" ")));
  }
});
afterEach(() => mock.restoreAll());

test("records the London commute in both GMT and BST", () => {
  for (const [time, expected] of [
    // GMT: London time is UTC.
    ["2027-01-04T06:59:00Z", false],
    ["2027-01-04T07:00:00Z", true],
    ["2027-01-04T09:59:00Z", true],
    ["2027-01-04T10:00:00Z", false],
    ["2027-01-04T15:59:00Z", false],
    ["2027-01-04T16:00:00Z", true],
    ["2027-01-04T19:59:00Z", true],
    ["2027-01-04T20:00:00Z", false],
    // BST: London is an hour ahead of UTC.
    ["2027-07-05T05:59:00Z", false],
    ["2027-07-05T06:00:00Z", true],
    ["2027-07-05T08:59:00Z", true],
    ["2027-07-05T09:00:00Z", false],
    ["2027-07-05T14:59:00Z", false],
    ["2027-07-05T15:00:00Z", true],
    ["2027-07-05T18:59:00Z", true],
    ["2027-07-05T19:00:00Z", false],
    // Weekends.
    ["2027-01-09T07:30:00Z", false],
    ["2027-01-10T07:30:00Z", false],
  ]) {
    assert.equal(isCommute(new Date(time)), expected, time);
  }
});

test("the timers cover all 420 minutes of a commute day in GMT and BST", () => {
  assert.equal(new Set(CRONS).size, 3);
  for (const cron of CRONS) {
    const hours = cron.split(" ")[1].split(",").flatMap((range) => {
      const [from, to = from] = range.split("-").map(Number);
      return Array.from({ length: to - from + 1 }, (_, i) => from + i);
    });
    for (const day of ["2027-01-04", "2027-07-05"]) {
      const minutes = hours.flatMap((hour) =>
        Array.from({ length: 60 }, (_, minute) =>
          Date.parse(`${day}T00:00Z`) + (hour * 60 + minute) * 60_000));
      assert.equal(minutes.filter((time) => isCommute(new Date(time))).length, 420);
    }
  }
});

test("has no public address and never records outgoing addresses", () => {
  assert.equal(CONFIG.workers_dev, false);
  assert.equal(CONFIG.preview_urls, false);
  assert.equal(CONFIG.observability.traces.enabled, false);
});

test("saves each answer untouched, under names the daily job reads", async () => {
  const calls = await record((url) => new Response(`[ "${url.pathname}" ]`));
  assert.equal(calls, 5);
  assert.deepEqual(Object.fromEntries(stored), {
    "tfl/raw/statuses/dt=2027-01-04/0730.json":
      '[ "/Line/Mode/tube,elizabeth-line,overground,dlr/Status" ]',
    "tfl/raw/arrivals/dt=2027-01-04/0730-tube.json": '[ "/Mode/tube/Arrivals" ]',
    "tfl/raw/arrivals/dt=2027-01-04/0730-elizabeth-line.json":
      '[ "/Mode/elizabeth-line/Arrivals" ]',
    "tfl/raw/arrivals/dt=2027-01-04/0730-overground.json":
      '[ "/Mode/overground/Arrivals" ]',
    "tfl/raw/arrivals/dt=2027-01-04/0730-dlr.json": '[ "/Mode/dlr/Arrivals" ]',
  });
  assert.deepEqual(logged, []);
});

test("asks TfL for nothing outside the commute", async () => {
  const calls = await record(() => new Response("[]"), {
    time: "2027-07-05T09:30:00Z",
  });
  assert.equal(calls, 0);
});

// Each failure below holds the key, as TfL's and the runtime's own can.
const failures = {
  "a 429": (url) => new Response(`{"relativeUri":"${url}"}`, { status: 429 }),
  "a 500 with a list": (url) => new Response(`["${url}"]`, { status: 500 }),
  "an error sent as a 200": (url) => new Response(`{"relativeUri":"${url}"}`),
  "an empty answer": () => new Response(""),
  "a broken connection": (url) => {
    throw new TypeError(`Failed to fetch ${url}`);
  },
};
for (const [name, fail] of Object.entries(failures)) {
  test(`${name} for one mode loses no other, retries nothing and hides the key`, async () => {
    const calls = await record((url) =>
      url.pathname.includes("/dlr/") ? fail(url) : new Response("[]"));
    assert.equal(calls, 5);
    assert.equal(stored.size, 4);
    assert.ok(![...stored.keys()].some((key) => key.includes("dlr")));
    assert.equal(logged.length, 1);
    assert.match(logged[0], /0730-dlr\.json/);
    assert.ok(!JSON.stringify([...stored, ...logged]).includes(KEY));
  });
}

test("a failed save loses only its own answer", async () => {
  await record(() => new Response("[]"), {
    put: async (key) => {
      if (key.includes("tube")) throw new Error(`R2 refused ${KEY}`);
      stored.set(key, "[]");
    },
  });
  assert.equal(stored.size, 4);
  assert.deepEqual(logged, [
    "Skipped tfl/raw/arrivals/dt=2027-01-04/0730-tube.json: Error",
  ]);
});
