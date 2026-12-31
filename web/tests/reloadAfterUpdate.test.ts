// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import page from "../index.html?raw";

const script = /<script>([\s\S]*?)<\/script>/.exec(page)![1]!;

/** Run the page's script, fail one file, and say what it did. */
async function fail(
  file: string,
  { status = 404, visit = "navigate" as string | null } = {},
) {
  document.body.textContent = "map";
  const location = { reload: vi.fn() };
  const performance = {
    getEntriesByType: () => (visit ? [{ type: visit }] : []),
  };
  const listeners: ((event: { target: unknown }) => unknown)[] = [];
  new Function("addEventListener", "fetch", "performance", "location", script)(
    (_: string, listener: (typeof listeners)[0]) => listeners.push(listener),
    async () => ({ status }),
    performance,
    location,
  );
  const holder = document.createElement("div");
  holder.innerHTML = file;
  await listeners[0]!({ target: holder.firstChild });
  return {
    reloads: location.reload.mock.calls.length,
    text: document.body.textContent,
  };
}

describe("when a file of the page is missing", () => {
  const script = '<script src="./assets/index-1.js"></script>';
  const missing = expect.stringContaining("couldn't load");
  afterEach(() => document.body.replaceChildren());

  it("reloads once, then says so", async () => {
    expect(await fail(script)).toEqual({ reloads: 1, text: "map" });
    expect(
      await fail('<link rel="stylesheet" href="./assets/index-1.css">'),
    ).toEqual({ reloads: 1, text: "map" });
    expect(await fail(script, { visit: "reload" })).toEqual({
      reloads: 0,
      text: missing,
    });
  });

  it("never reloads if it can't tell whether it already has", async () => {
    expect(await fail(script, { visit: null })).toEqual({
      reloads: 0,
      text: missing,
    });
  });

  it("does nothing if the visitor stopped it or it isn't ours", async () => {
    const nothing = { reloads: 0, text: "map" };
    expect(await fail(script, { status: 200 })).toEqual(nothing);
    expect(
      await fail('<script src="chrome-extension://x/a.js"></script>'),
    ).toEqual(nothing);
    expect(await fail("<img>", { visit: "reload" })).toEqual(nothing);
  });
});
