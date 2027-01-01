// @vitest-environment jsdom
import { setPlaceFinder } from "../src/ui/areaName";
import { formatWorkplaceWithWalk } from "../src/ui/officeWalk";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildExportFilename,
  copyTextToClipboard,
  downloadTextFile,
  escapeCsvCell,
  escapeMarkdownCell,
  formatShortlistCsv,
  formatShortlistMarkdown,
  neutralizeSpreadsheetFormula,
} from "../src/ui/exportData";
import type { ShortlistArea } from "../src/ui/topAreas/ranking";

function makeArea(overrides: Partial<ShortlistArea> = {}): ShortlistArea {
  return {
    hexId: "89194ad292fffff",
    stationId: "barking",
    stationName: "Barking",
    activeMins: 36,
    rentGbp: 1450,
    crimeRatePer1k: 62.4,
    lat: 51.539,
    lon: 0.081,
    nearby: [],
    ...overrides,
  };
}

describe("exportData", () => {
  afterEach(() => {
    setPlaceFinder(null);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    document.body.innerHTML = "";
  });

  it("names the place first, then the stations that tell it apart", () => {
    setPlaceFinder(() => "Croydon");
    const areas = [
      makeArea({ stationName: "East Croydon", nearby: ["West Croydon"] }),
      makeArea({ stationName: "Croydon" }),
    ];
    const csv = formatShortlistCsv(areas);
    expect(csv).toContain('"Croydon (near East Croydon, also West Croydon)"');
    expect(csv).toContain("2,Croydon,");
    expect(formatShortlistMarkdown(areas)).toContain(
      "| Croydon (near East Croydon, also West Croydon) |",
    );
  });

  it("names what matters, and says how each area does on it", () => {
    const whatMatters = {
      label: "Quiet streets, Park",
      explain: (h3Index: string) => `54 dB at ${h3Index}`,
    };
    const areas = [makeArea()];
    expect(formatShortlistCsv(areas, { whatMatters }).split("\r\n")).toEqual([
      'Rank,Area,Commute (min),Rent (GBP/mo),Crime (/1k/yr),"What matters: Quiet streets, Park"',
      "1,Barking,36,1450,62,54 dB at 89194ad292fffff",
    ]);
    const markdown = formatShortlistMarkdown(areas, { whatMatters });
    expect(markdown).toContain(
      "| Crime (/1k/yr) | What matters: Quiet streets, Park |",
    );
    expect(markdown).toContain("| 62 | 54 dB at 89194ad292fffff |");
  });

  it("neutralizes spreadsheet formula prefixes and applies RFC-4180 CSV quoting", () => {
    expect(neutralizeSpreadsheetFormula("=CMD()")).toBe("'=CMD()");
    expect(neutralizeSpreadsheetFormula("+2+2")).toBe("'+2+2");
    expect(neutralizeSpreadsheetFormula("-100")).toBe("'-100");
    expect(neutralizeSpreadsheetFormula("@SUM(A1)")).toBe("'@SUM(A1)");
    expect(neutralizeSpreadsheetFormula("\tindented")).toBe("'\tindented");
    expect(neutralizeSpreadsheetFormula("\rcr")).toBe("'\rcr");
    expect(neutralizeSpreadsheetFormula("King's Cross")).toBe("King's Cross");

    // Combines formula neutralization with RFC-4180 quoting when commas, quotes, or newlines appear.
    expect(escapeCsvCell('=HYPERLINK("http://evil", "Click")')).toBe(
      `"'=HYPERLINK(""http://evil"", ""Click"")"`,
    );
    expect(escapeCsvCell('St John, "East"')).toBe(`"St John, ""East"""`);
    expect(escapeCsvCell("Line 1\nLine 2")).toBe('"Line 1\nLine 2"');
    expect(escapeCsvCell("\rFormula")).toBe(`"'\rFormula"`);
    expect(escapeCsvCell(null)).toBe("");
    expect(escapeCsvCell(undefined)).toBe("");
    expect(escapeCsvCell(1750)).toBe("1750");

    expect(escapeMarkdownCell("A | B\nLine 2")).toBe("A \\| B Line 2");
    expect(escapeMarkdownCell("a\\|b")).toBe("a\\\\\\|b");
  });

  it("names the walk added to a preset, but not one from an address", () => {
    const pin = { label: "Bank", hubId: "bank_monument", lat: 51.5, lng: 0 };
    expect(formatWorkplaceWithWalk({ ...pin, officeWalkMins: 6 })).toBe(
      "Bank (6 min walk)",
    );
    expect(formatWorkplaceWithWalk(pin)).toBe("Bank");
  });

  it("formats shortlist CSV and Markdown with and without crime data and names nearby stations", () => {
    const areas: ShortlistArea[] = [
      makeArea({
        stationName: "Barking",
        activeMins: 36,
        rentGbp: 1450,
        crimeRatePer1k: 62.4,
      }),
      makeArea({
        stationId: "st_2",
        stationName: "=Hack, \"North\" | East",
        nearby: ["Bow", "Mile End"],
        activeMins: 28,
        rentGbp: 0,
        crimeRatePer1k: 0,
      }),
      makeArea({
        stationId: "st_3",
        stationName: "+UnsafePrefix",
        activeMins: 22,
        rentGbp: 2100,
        crimeRatePer1k: 112.7,
      }),
    ];

    const csvWithCrime = formatShortlistCsv(areas, { hasCrime: true });
    expect(csvWithCrime.split("\r\n")).toEqual([
      "Rank,Area,Commute (min),Rent (GBP/mo),Crime (/1k/yr)",
      "1,Barking,36,1450,62",
      '2,"\'=Hack, ""North"" | East (also Bow, Mile End)",28,,',
      "3,'+UnsafePrefix,22,2100,113",
    ]);

    const csvWithoutCrime = formatShortlistCsv(areas, { hasCrime: false });
    expect(csvWithoutCrime.split("\r\n")).toEqual([
      "Rank,Area,Commute (min),Rent (GBP/mo)",
      "1,Barking,36,1450",
      '2,"\'=Hack, ""North"" | East (also Bow, Mile End)",28,',
      "3,'+UnsafePrefix,22,2100",
    ]);

    const mdWithCrime = formatShortlistMarkdown(areas, {
      workplaceLabel: "King's Cross",
      modeLabel: "P90",
      rentBedroomsLabel: "1-bed",
      maxCutoffMins: 60,
      sortLabel: "Best match",
      hasCrime: true,
    });
    expect(mdWithCrime).toContain(
      "### Top areas (King's Cross \\| P90 \\| 1-bed \\| <=60m \\| Best match)",
    );
    expect(mdWithCrime).toContain(
      "| Rank | Area | Commute (min) | Rent (GBP/mo) | Crime (/1k/yr) |",
    );
    expect(mdWithCrime).toContain("| 1 | Barking | 36 | 1,450 | 62 |");
    expect(mdWithCrime).toContain(
      '| 2 | =Hack, "North" \\| East (also Bow, Mile End) | 28 | - | - |',
    );
    expect(mdWithCrime).toContain("| 3 | +UnsafePrefix | 22 | 2,100 | 113 |");

    expect(
      formatShortlistMarkdown([], { maxCutoffMins: 60, maxChanges: 0 }),
    ).toContain("### Top areas (<=60m \\| Direct only)");

    // Name the office days only when they differ from the usual five.
    const heading = (officeDays: number) =>
      formatShortlistMarkdown([], { workplaceLabel: "Bank", officeDays });
    expect(heading(1)).toContain("### Top areas (Bank \\| 1 day a week)");
    expect(heading(5)).toContain("### Top areas (Bank)");

    const mdWithoutCrime = formatShortlistMarkdown(areas.slice(0, 1), {
      hasCrime: false,
    });
    expect(mdWithoutCrime).toBe(
      [
        "| Rank | Area | Commute (min) | Rent (GBP/mo) |",
        "| ---: | --- | ---: | ---: |",
        "| 1 | Barking | 36 | 1,450 |",
      ].join("\n"),
    );
  });

  it("builds sanitized export filenames and triggers Blob download with object URL revocation", () => {
    expect(
      buildExportFilename("london-commute-top-areas", "King's Cross"),
    ).toBe("london-commute-top-areas-king-s-cross.csv");
    expect(buildExportFilename("london-commute-top-areas", "   ")).toBe(
      "london-commute-top-areas.csv",
    );

    const createObjectURL = vi.fn(() => "blob:mock-csv-url");
    const revokeObjectURL = vi.fn();
    vi.stubGlobal("URL", {
      createObjectURL,
      revokeObjectURL,
    });

    const clickSpy = vi
      .spyOn(HTMLAnchorElement.prototype, "click")
      .mockImplementation(() => {});

    const ok = downloadTextFile(
      "Rank,Area\r\n1,Barking",
      "top-areas.csv",
      "text/csv;charset=utf-8",
    );
    expect(ok).toBe(true);
    expect(createObjectURL).toHaveBeenCalledTimes(1);
    const createdBlob = (createObjectURL.mock.calls[0] as unknown[])[0];
    expect(createdBlob).toBeInstanceOf(Blob);
    expect((createdBlob as Blob).type).toBe("text/csv;charset=utf-8");
    expect(clickSpy).toHaveBeenCalledTimes(1);
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:mock-csv-url");
    expect(document.body.querySelector("a")).toBeNull();
  });

  it("copies text via Clipboard API and falls back to execCommand when clipboard write fails", async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });

    expect(await copyTextToClipboard("hello md")).toBe(true);
    expect(writeText).toHaveBeenCalledWith("hello md");

    // Fall back to document.execCommand when Clipboard API rejects.
    writeText.mockRejectedValueOnce(new Error("Permission denied"));
    const execCommand = vi.fn(() => true);
    Object.defineProperty(document, "execCommand", {
      configurable: true,
      value: execCommand,
    });

    expect(await copyTextToClipboard("fallback md")).toBe(true);
    expect(execCommand).toHaveBeenCalledWith("copy");
    expect(document.body.querySelector("textarea")).toBeNull();
  });
});
