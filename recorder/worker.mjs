// Save TfL's live trains to R2 each minute of the weekday commute. The daily
// job in etl/ (tfl compact) turns the saved answers into one file per day.
// A run gets 10 ms of processor time, so share the answers between timers. All
// run each minute of the commute. A spare hour here and there tells them apart.
const TIMERS = {
  "6-9,15-19": ["tube"],
  "5-9,15-19": ["overground"],
  "6-10,15-19": ["elizabeth-line", "dlr", "statuses"],
};
const LONDON = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Europe/London",
  weekday: "short",
  hour: "2-digit",
});

/** Check for a weekday from 07:00 to 10:00 or 16:00 to 20:00 in London. */
export function isCommute(time) {
  // The time reads like 'Mon, 07'.
  return /^(Mon|Tue|Wed|Thu|Fri)\W+(0[7-9]|1[6-9])$/.test(LONDON.format(time));
}

/** Copy one answer from TfL to R2, or return why it could not be saved. */
async function save(path, key, env) {
  const url = new URL(path, "https://api.tfl.gov.uk");
  url.searchParams.set("app_key", env.TFL_APP_KEY);
  const response = await fetch(url, {
    // Unpacking gzip would use some of a run's processor time.
    headers: { "Accept-Encoding": "identity" },
    redirect: "manual",
    signal: AbortSignal.timeout(25_000),
  });
  if (response.status !== 200) return `TfL answered ${response.status}`;
  // R2 needs the length up front, and TfL does not send it.
  const body = await response.arrayBuffer();
  // TfL's errors are objects that repeat the address, which holds the key.
  const [first] = new Uint8Array(body);
  if (first !== "[".charCodeAt(0)) return "TfL did not send a list";
  await env.RECORDINGS.put(key, body);
}

export default {
  async scheduled({ cron, scheduledTime }, env) {
    if (!isCommute(scheduledTime)) return;
    const [day, clock] = new Date(scheduledTime).toISOString().split("T");
    const minute = clock.slice(0, 5).replace(":", "");
    // One failure must not lose the rest. Never retry: the next minute is soon.
    await Promise.all(
      TIMERS[cron.split(" ")[1]].map(async (name) => {
        const [path, key] =
          name === "statuses"
            ? ["/Line/Mode/tube,elizabeth-line,overground,dlr/Status",
               `tfl/raw/statuses/dt=${day}/${minute}.json`]
            : [`/Mode/${name}/Arrivals?count=-1`,
               `tfl/raw/arrivals/dt=${day}/${minute}-${name}.json`];
        // An error's own message can hold the address, so log only its name.
        const problem = await save(path, key, env).catch((error) => error.name);
        if (problem) console.error(`Skipped ${key}: ${problem}`);
      }),
    );
  },
};
