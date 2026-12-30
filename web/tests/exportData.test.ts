// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildExportFilename,
  copyTextToClipboard,
  downloadTextFile,
  escapeCsvCell,
  escapeMarkdownCell,
  formatComparisonCsv,
  formatComparisonMarkdown,
  formatShortlistCsv,
  formatShortlistMarkdown,
  neutralizeSpreadsheetFormula,
  type ComparisonExportEntry,
} from "../src/ui/exportData";
import type { ShortlistArea } from "../src/ui/shortlistPanel";

function makeArea(overrides: Partial<ShortlistArea> = {}): ShortlistArea {
  return {
    hexId: "89194ad292fffff",
    stationId: "barking",
    stationName: "Barking",
    isApproximateStation: false,
    activeMins: 36,
    walkMins: 5,
    accessMode: "walk",
    rentGbp: 1450,
    crimeRatePer1k: 62.4,
    lat: 51.539,
    lon: 0.081,
    ...overrides,
  };
}

describe("exportData", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    document.body.innerHTML = "";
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
  });

  it("formats shortlist CSV and Markdown with and without crime data and handles approximate stations", () => {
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
        isApproximateStation: true,
        activeMins: 28,
        rentGbp: 0,
        crimeRatePer1k: 0,
      }),
      makeArea({
        stationId: "st_3",
        stationName: "+UnsafePrefix",
        isApproximateStation: false,
        activeMins: 22,
        rentGbp: 2100,
        crimeRatePer1k: 112.7,
      }),
    ];

    const csvWithCrime = formatShortlistCsv(areas, { hasCrime: true });
    expect(csvWithCrime.split("\r\n")).toEqual([
      "Rank,Area,Commute (min),Rent (GBP/mo),Crime (/1k/yr)",
      "1,Barking,36,1450,62",
      '2,"Near =Hack, ""North"" | East",28,,',
      "3,'+UnsafePrefix,22,2100,113",
    ]);

    const csvWithoutCrime = formatShortlistCsv(areas, { hasCrime: false });
    expect(csvWithoutCrime.split("\r\n")).toEqual([
      "Rank,Area,Commute (min),Rent (GBP/mo)",
      "1,Barking,36,1450",
      '2,"Near =Hack, ""North"" | East",28,',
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
      '| 2 | Near =Hack, "North" \\| East | 28 | - | - |',
    );
    expect(mdWithCrime).toContain("| 3 | +UnsafePrefix | 22 | 2,100 | 113 |");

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

  it("formats comparison CSV and Markdown including optional columns and formula neutralization", () => {
    const entries: ComparisonExportEntry[] = [
      {
        areaName: "Stratford",
        scheduledMins: 18,
        p50Mins: 21,
        p90Mins: 26,
        satLateMins: 32,
        rentGbp: 1950,
        soldPriceKGbp: 465,
        crimeRatePer1k: 94.6,
        councilTaxBandDGbp: 1710,
        gigabitPct: 92.4,
      },
      {
        areaName: "@Formula, Area",
        scheduledMins: 25,
        p50Mins: 29,
        p90Mins: 36,
        satLateMins: null,
        rentGbp: 1620,
        soldPriceKGbp: null,
        crimeRatePer1k: 51.2,
        councilTaxBandDGbp: 1580,
        gigabitPct: 81,
      },
    ];

    const csv = formatComparisonCsv(entries, { hasCrime: true });
    expect(csv.split("\r\n")).toEqual([
      "Area,Scheduled (min),P50 (min),P90 (min),Sat Late (min),Rent (GBP/mo),Sold Price (k GBP),Crime (/1k/yr),Council Tax Band D (GBP/yr),Gigabit (%)",
      "Stratford,18,21,26,32,1950,465,95,1710,92",
      `"'@Formula, Area",25,29,36,,1620,,51,1580,81`,
    ]);

    const md = formatComparisonMarkdown(entries, {
      workplaceLabel: "Bank",
      secondWorkplaceLabel: "Canary Wharf",
      rentBedroomsLabel: "2-bed",
      hasCrime: true,
    });
    expect(md).toContain("### Area comparison (Bank + Canary Wharf \\| 2-bed)");
    expect(md).toContain(
      "| Area | Scheduled (min) | P50 (min) | P90 (min) | Sat Late (min) | Rent (GBP/mo) | Sold Price (k GBP) | Crime (/1k/yr) | Council Tax Band D (GBP/yr) | Gigabit (%) |",
    );
    expect(md).toContain(
      "| Stratford | 18 | 21 | 26 | 32 | 1,950 | 465 | 95 | 1,710 | 92% |",
    );
    expect(md).toContain(
      "| @Formula, Area | 25 | 29 | 36 | - | 1,620 | - | 51 | 1,580 | 81% |",
    );

    // Omits optional columns when absent from entries.
    const minimalCsv = formatComparisonCsv(
      [
        {
          areaName: "Hatfield",
          scheduledMins: 28,
          p50Mins: 32,
          p90Mins: 39,
          satLateMins: 52,
          rentGbp: 1400,
        },
      ],
      { hasCrime: false },
    );
    expect(minimalCsv.split("\r\n")).toEqual([
      "Area,Scheduled (min),P50 (min),P90 (min),Sat Late (min),Rent (GBP/mo)",
      "Hatfield,28,32,39,52,1400",
    ]);
  });

  it("builds sanitized export filenames and triggers Blob download with object URL revocation", () => {
    expect(
      buildExportFilename("london-commute-top-areas", "csv", "King's Cross"),
    ).toBe("london-commute-top-areas-king-s-cross.csv");
    expect(buildExportFilename("london-commute-top-areas", "csv", "   ")).toBe(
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
