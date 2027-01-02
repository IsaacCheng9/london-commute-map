// Build any commit's site and engine, and keep them for next time.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "../..");
const OUT = join(ROOT, "target/bench");
const HOST =
  process.platform === "darwin"
    ? "aarch64-apple-darwin"
    : "x86_64-unknown-linux-musl";

function run(cwd, command, args, env = {}) {
  // Keep build output off the results, but in sight if something fails.
  const stdio = ["ignore", 2, 2];
  execFileSync(command, args, { cwd, stdio, env: { ...process.env, ...env } });
}

/** Fetch the release of wasm-bindgen that a commit needs, which can differ. */
function fetchBindgen(source) {
  const lock = readFileSync(join(source, "Cargo.lock"), "utf8");
  const [, version] = /name = "wasm-bindgen"\nversion = "(.+)"/.exec(lock);
  const name = `wasm-bindgen-${version}-${HOST}`;
  const bin = join(OUT, name, "wasm-bindgen");
  if (!existsSync(bin)) {
    const url = `https://github.com/wasm-bindgen/wasm-bindgen/releases/download/${version}/${name}.tar.gz`;
    run(OUT, "curl", ["-sSfLO", "--retry", "3", url]);
    run(OUT, "tar", ["-xzf", `${name}.tar.gz`]);
  }
  return bin;
}

/** Build router-cli for an already-extracted commit folder. */
function buildCli(source) {
  const target = join(OUT, "cargo");
  // Drop workspace crates from the shared target dir so Cargo recompiles this
  // commit's sources even when their mtimes predate another commit's build,
  // while external dependency crates stay cached.
  run(source, "cargo", [
    "clean",
    "--release",
    "--target-dir",
    target,
    "-p",
    "router-core",
    "-p",
    "router-cli",
  ]);
  const cargo = ["build", "--release", "--locked", "--target-dir", target];
  run(source, "cargo", [...cargo, "-p", "router-cli"]);
  run(source, "cp", [join(target, "release/router-cli"), "."]);
}

/** Build a commit, and return its folder. */
export function build(sha, { withCli = true } = {}) {
  const source = join(OUT, sha);
  if (existsSync(join(source, "done"))) {
    if (withCli && !existsSync(join(source, "router-cli"))) {
      buildCli(source);
    }
    return source;
  }
  console.error(`Building ${sha.slice(0, 8)}`);
  mkdirSync(source, { recursive: true });
  run(ROOT, "git", ["archive", "-o", join(source, "source.tar"), sha]);
  // Date the files now, or Cargo takes the last commit's build for this one's.
  run(source, "tar", ["-xmf", "source.tar"]);

  const web = join(source, "web");
  run(web, "npm", ["ci", "--no-audit", "--no-fund"]);
  run(web, "npm", ["run", "build"], {
    VITE_SNAPSHOT_BASE_URL: "/data/",
    VITE_WASM_URL: "/wasm/router_wasm.js",
  });

  // Share compiled libraries between commits, as few change between them.
  const target = join(OUT, "cargo");
  const cargo = ["build", "--release", "--locked", "--target-dir", target];
  if (withCli) {
    buildCli(source);
  }
  const wasm = "wasm32-unknown-unknown";
  run(source, "cargo", [...cargo, "-p", "router-wasm", "--target", wasm]);
  const module = join(target, wasm, "release/router_wasm.wasm");
  const bindgen = ["--target", "web", "--out-dir", "web/dist/wasm", module];
  run(source, fetchBindgen(source), bindgen);
  run(source, "touch", ["done"]);
  return source;
}
