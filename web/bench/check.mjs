// Check that the speed checks can still use this commit's page. Slow times pass.
import { execFileSync } from "node:child_process";
import { build } from "./build.mjs";
import { readData } from "./data.mjs";
import { launch, serve, visit } from "./page.mjs";

const args = ["rev-parse", "HEAD"];
const sha = execFileSync("git", args, { encoding: "utf8" }).trim();
const server = await serve(build(sha), readData);
const browser = await launch();
// Warm up, as Chrome's first page is the slowest and could time out.
await visit(browser, server, { warmUp: true });
const figures = await visit(browser, server);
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
  console.log("The speed checks can measure everything.");
}
