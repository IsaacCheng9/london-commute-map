// Compare the speed of two commits: node web/bench/compare.mjs <before> <after>
import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { build } from "./build.mjs";
import { launch, serve, visit } from "./page.mjs";
import { compare, table } from "./verdict.mjs";

const DATA =
  "https://pub-15b2ed6da2f64416ac40a0756b58b606.r2.dev/snapshots/latest";

const files = {};
/** Download each data file once, so that both versions see the same data. */
const readData = (name) => (files[name] ??= download(name));

async function download(name, tries = 3) {
  try {
    const response = await fetch(`${DATA}/${name}`);
    // Some data has fewer files, but any other failure is not the site's.
    if (response.status === 404) return undefined;
    if (!response.ok) throw new Error(`status ${response.status}`);
    return Buffer.from(await response.arrayBuffer());
  } catch (error) {
    if (tries > 1) {
      await new Promise((resolve) => setTimeout(resolve, 3000));
      return download(name, tries - 1);
    }
    console.log(`Could not download ${name}: ${error.message}`);
    return process.exit(1);
  }
}

function benchEngine(folder) {
  const program = join(folder, "router-cli");
  const args = ["bench", "--samples", "10"];
  // Keep the best of three, as Chrome may still be closing during the first.
  const times = [1, 2, 3].map(() => {
    const output = execFileSync(program, args, { encoding: "utf8" });
    // Read the typical time, which comes after the number of runs a second.
    return Number(/isochrone .*\|.*\|(.*)\|/.exec(output)[1]);
  });
  return { "Engine: whole map": Math.min(...times) };
}

function weigh(folder) {
  const size = (path, ending) =>
    readdirSync(join(folder, path))
      .filter((name) => name.endsWith(ending))
      .map((name) => gzipSync(readFileSync(join(folder, path, name))).length)
      .reduce((total, bytes) => total + bytes / 1000, 0);
  return {
    "JavaScript download": size("web/dist/assets", ".js"),
    "Engine download": size("web/dist/wasm", ".wasm"),
  };
}

const commits = process.argv.slice(2, 4).map((name) => {
  const args = ["rev-parse", "--verify", `${name}^{commit}`];
  return execFileSync("git", args, { encoding: "utf8" }).trim();
});
const folders = commits.map(build);
const sizes = folders.map(weigh);
const servers = await Promise.all(folders.map((f) => serve(f, readData)));
const browser = await launch();
const use = (i, options) => visit(browser, servers[i], options);

/** Use each version in turns for a minute, swapping who goes first. */
async function takeTurns() {
  const turns = [[], []];
  const end = Date.now() + 60_000;
  for (let turn = 0; turn < 3 || Date.now() < end; turn++) {
    for (const i of turn % 2 ? [1, 0] : [0, 1]) {
      const engine = benchEngine(folders[i]);
      turns[i].push({ ...sizes[i], ...engine, ...(await use(i)) });
    }
  }
  return compare(...turns);
}

const [before, after] = commits.map((sha) => sha.slice(0, 8));
console.log(`## Speed of ${after} against ${before}\n`);
// Warm up, and find out which versions can read today's data.
const explain = ({ message }) => console.log(`${message}\n`);
const readable = [
  await use(0, { warmUp: true }).catch(explain),
  await use(1, { warmUp: true }).catch(explain),
];
if (!readable[1]) {
  console.log("**The newer version did not load today's map data.**");
  process.exitCode = 1;
} else if (!readable[0]) {
  console.log(
    "**The older version did not load today's map data, so nothing was " +
      "measured.** If this is the daily check and it happens again, move " +
      "web/bench/starting-commit.txt to a newer commit.",
  );
  // Fail, as nobody hears about a check that quietly stops measuring.
  process.exitCode = 1;
} else {
  let rows = await takeTurns();
  // Look again before believing that something is slower.
  if (rows.some((row) => row.failed)) {
    const failed = rows.filter((row) => row.failed).map((row) => row.name);
    rows = (await takeTurns()).map((row) => ({
      ...row,
      failed: row.failed && failed.includes(row.name),
    }));
  }
  console.log(table(rows));
  const slower = rows.filter((row) => row.failed).map((row) => row.name);
  if (slower.length > 0) {
    console.log(`\n**Clearly slower, larger or missing: ${slower.join(", ")}.**`);
    process.exitCode = 1;
  }
}
await browser.close();
for (const server of servers) server.close();
