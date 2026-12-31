// @vitest-environment jsdom
import { latLngToCell } from "h3-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAreaFacts } from "../src/app/areaFacts";
import { loadPeople } from "../src/app/people";
import shippedFile from "../src/app/people.json?raw";
import { setState } from "../src/app/store";
import type { HexExplanation } from "../src/worker/types";

const [first, second] = ["89194ad14d3ffff", "89194ad14d7ffff"];
/** Two areas, the second of which has people but too few homes. */
const SMALL = {
  areas: [0x194ad14d3, 4],
  figures: {
    twenties: { tenths: [5, 6, 7, 8, 9, 10, 20, 30, 40], values: [31, 5] },
    privateRent: { tenths: [5, 6, 7, 8, 9, 10, 20, 30, 40], values: [50, null] },
  },
};
const answer = (body: unknown) => new Response(JSON.stringify(body));
const fetchMock = vi.fn<typeof fetch>();

beforeEach(() => {
  vi.stubGlobal("fetch", fetchMock);
  setState({ engineSource: "wasm" });
});
afterEach(() => {
  setState({ explanation: null });
  vi.unstubAllGlobals();
  fetchMock.mockReset();
});

describe("loadPeople", () => {
  it("compares each area's own figures with the map", async () => {
    fetchMock.mockResolvedValue(answer(SMALL));
    const lookup = await loadPeople();
    expect(lookup(first!)).toEqual({
      twenties: { value: 31, moreThanPct: 80 },
      privateRent: { value: 50, moreThanPct: 90 },
    });
  });

  it("leaves out unknown figures and areas instead of calling them 0", async () => {
    fetchMock.mockResolvedValue(answer(SMALL));
    const lookup = await loadPeople();
    expect(lookup(second!)).toEqual({ twenties: { value: 5, moreThanPct: 0 } });
    expect(lookup("89194ad32c7ffff")).toEqual({});
  });

  it("reads the file the site ships", async () => {
    fetchMock.mockResolvedValue(new Response(shippedFile));
    const lookup = await loadPeople();
    // A university campus in Mile End, a suburb, and somewhere in between.
    const campus = lookup(latLngToCell(51.524, -0.04, 9));
    const suburb = lookup(latLngToCell(51.559, 0.2509, 9));
    expect(campus.twenties).toEqual({ value: 35, moreThanPct: 90 });
    expect(suburb.over65).toEqual({ value: 29, moreThanPct: 90 });
    const middling = lookup(latLngToCell(51.5566, -0.178, 9));
    expect(middling.over65).toEqual({ value: 18, moreThanPct: 50 });
    expect(campus.medianAge!.value).toBeLessThan(suburb.medianAge!.value);
  });
});

describe("who lives in the areas shown", () => {
  function createFacts(getTabledHexIds: () => readonly string[] = () => []) {
    const showPeople = vi.fn();
    const facts = createAreaFacts({
      workerClient: {} as never,
      times: { isCurrent: () => false },
      getTabledHexIds,
      showPlaces: () => {},
      showLastTrains: () => {},
      showBackups: () => {},
      showPeople,
    });
    return { facts, showPeople };
  }
  const open = (h3Index: string) =>
    setState({ explanation: { h3Index } as HexExplanation });

  it("downloads the file only once an area is open, and only once", async () => {
    fetchMock.mockImplementation(async () => answer(SMALL));
    const { facts, showPeople } = createFacts();
    await facts.loadNearestPlaces();
    expect(fetchMock).not.toHaveBeenCalled();

    open(first!);
    void facts.loadNearestPlaces();
    void facts.loadNearestPlaces();
    await vi.waitFor(() => expect(showPeople).toHaveBeenCalledOnce());
    expect(facts.getPeople(first!)?.twenties?.value).toBe(31);
    open(second!);
    await facts.loadNearestPlaces();
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("downloads the file for a table of areas without an open area", async () => {
    fetchMock.mockImplementation(async () => answer(SMALL));
    let tabled: readonly string[] = [];
    const { facts, showPeople } = createFacts(() => tabled);
    await facts.loadNearestPlaces();
    expect(fetchMock).not.toHaveBeenCalled();

    tabled = [first!, second!];
    await facts.loadNearestPlaces();
    await vi.waitFor(() => expect(showPeople).toHaveBeenCalledOnce());
    expect(facts.getPeople(second!)?.twenties?.value).toBe(5);
  });

  it("keeps real figures out of the demo, where all others are made up", async () => {
    fetchMock.mockImplementation(async () => answer(SMALL));
    setState({ engineSource: "demo" });
    const { facts, showPeople } = createFacts();
    open(first!);
    await facts.loadNearestPlaces();
    expect(fetchMock).not.toHaveBeenCalled();

    // The map can also turn into the demo after the file arrives.
    setState({ engineSource: "wasm" });
    await facts.loadNearestPlaces();
    await vi.waitFor(() => expect(showPeople).toHaveBeenCalledOnce());
    setState({ engineSource: "demo" });
    expect(facts.getPeople(first!)).toBeUndefined();
  });

  it.each([
    ["is missing", async () => new Response(null, { status: 404 })],
    ["can't be reached", async () => Promise.reject(new TypeError("offline"))],
    ["isn't the file", async () => new Response("<!doctype html>")],
  ])("carries on when it %s, and tries again", async (_name, fail) => {
    fetchMock.mockImplementationOnce(fail);
    fetchMock.mockImplementation(async () => answer(SMALL));
    const { facts, showPeople } = createFacts();
    open(first!);
    await facts.loadNearestPlaces();
    await new Promise((resolve) => setTimeout(resolve));
    expect(facts.getPeople(first!)).toBeUndefined();
    expect(showPeople).not.toHaveBeenCalled();

    await facts.loadNearestPlaces();
    await vi.waitFor(() => expect(showPeople).toHaveBeenCalledOnce());
    expect(facts.getPeople(first!)?.twenties?.value).toBe(31);
  });
});
