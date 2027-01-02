// Check that the speed checks can still use this commit's page. Slow times pass.
import { execFileSync } from "node:child_process";
import { build } from "./build.mjs";
import { readData } from "./data.mjs";
import { launch, serve, visit } from "./page.mjs";

const args = ["rev-parse", "HEAD"];
const sha = execFileSync("git", args, { encoding: "utf8" }).trim();
const server = await serve(build(sha, { withCli: false }), readData);
const browser = await launch();
const use = (options) =>
  visit(browser, server, options).catch((error) => ({
    "The whole page": error.message.split("\n")[0],
  }));
// Warm up, as Chrome's first page is the slowest and could time out.
await use({ warmUp: true });
const figures = await use();
await browser.close();
server.close();

// A figure holds the reason when it could not be measured.
const broken = Object.entries(figures ?? { "Map data": "did not load" }).filter(
  ([, value]) => !Number.isFinite(value),
);
if (broken.length > 0) {
  console.log("The speed checks cannot measure:");
  for (const [name, reason] of broken) console.log(`- ${name}: ${reason}`);
  console.log("If the page changed on purpose, update web/bench/page.mjs.");
  process.exitCode = 1;
} else {
  console.log("The speed checks can still use the page.");
}
