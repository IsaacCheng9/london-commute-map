import {
  createExpression,
  featureFilter,
  type FilterSpecification,
  type StylePropertySpecification,
} from "@maplibre/maplibre-gl-style-spec";
import { expect, it, vi } from "vitest";
import keptFeatures from "../../scripts/basemap-filter.json?raw";
import buildScript from "../../scripts/build-pmtiles.sh?raw";
import { PLACE_NAMES_LAYER_ID, resolveBasemapStyle } from "../src/map/style";
import { readStylesCss } from "./readStylesCss";

vi.mock("maplibre-gl", () => ({ default: {} }));

it("uses attributed demo tiles unless a PMTiles archive is configured", () => {
  expect(resolveBasemapStyle(" ").sources.osm).toMatchObject({
    type: "raster",
    tiles: ["https://tile.openstreetmap.org/{z}/{x}/{y}.png"],
    attribution: expect.stringContaining("https://www.openstreetmap.org/copyright"),
  });
  const url = "https://tiles.example.test/london.pmtiles";
  for (const source of [url, "pmtiles://" + url]) {
    expect(resolveBasemapStyle(source).sources.protomaps).toMatchObject({
      type: "vector", url: "pmtiles://" + url,
    });
  }
});

it("filters PMTiles layers by the Protomaps v4 schema", () => {
  const { layers } = resolveBasemapStyle("https://tiles.example.test/v4.pmtiles");
  const filters = Object.fromEntries(
    layers.flatMap((layer) =>
      "filter" in layer && layer.filter ? [[layer.id, layer.filter]] : [],
    ),
  );
  expect(filters).toEqual({
    "landuse-parks": [
      "in", "kind",
      "park", "wood", "forest", "grass", "grassland", "meadow", "nature_reserve",
    ],
    water: ["==", "$type", "Polygon"],
    "roads-minor": ["==", "kind", "minor_road"],
    "roads-major": ["in", "kind", "highway", "major_road"],
    railways: ["==", "kind", "rail"],
  });
});

it("draws nothing that the street map's build script leaves out", () => {
  // The style reads properties with `get` or in filters like `["==", "kind", "rail"]`.
  const PROPERTY = /\["(?:get|has|!has|in|!in|[=!<>]=?)","([^"$]+)"/g;
  const list = (option: string) =>
    [...buildScript.matchAll(RegExp(`--${option}=(\\w+)`, "g"))].map(([, name]) => name);
  const kept: Record<string, FilterSpecification> = JSON.parse(keptFeatures);
  const { layers } = resolveBasemapStyle("https://tiles.example.test/v4.pmtiles");
  for (const layer of layers) {
    if (!("source-layer" in layer)) continue;
    const name = layer["source-layer"]!;
    expect(list("layer")).toContain(name);
    for (const [, key] of JSON.stringify(layer).matchAll(PROPERTY)) {
      expect(list("include")).toContain(key);
    }
    if (!kept[name]) continue;
    // Try each kind that the layer names, wherever the layer is drawn. Areas
    // are filled in, and everything else here is a line.
    const [draws, keeps] = [featureFilter(layer.filter), featureFilter(kept[name])];
    const type = layer.type === "fill" ? 3 : 2;
    const drawn: string[] = [];
    for (const kind of JSON.stringify(layer.filter).match(/\w+/g)!) {
      for (let zoom = layer.minzoom ?? 0; zoom <= 15; zoom++) {
        const feature = { type, properties: { kind, $zoom: zoom } } as never;
        if (!draws.filter({ zoom }, feature)) continue;
        drawn.push(kind);
        expect(keeps.filter({ zoom }, feature), `${kind} at ${zoom}`).toBe(true);
      }
    }
    expect(drawn).not.toEqual([]);
  }
});

it("ships no earth layer and nothing below zoom 7", () => {
  // The background layer paints the earth's #f4f2ec, so the style draws no
  // source-layer of its own, and the map is clamped to minZoom 7.2 anyway.
  const layers = resolveBasemapStyle("https://tiles.example.test/v4.pmtiles").layers;
  expect(layers.find(({ id }) => id === "background")).toMatchObject({
    type: "background",
    paint: { "background-color": "#f4f2ec" },
  });
  expect(
    layers.flatMap((layer) =>
      "source-layer" in layer ? [layer["source-layer"]] : [],
    ),
  ).not.toContain("earth");
  const keptLayers = [
    ...buildScript.matchAll(/--layer=(\w+)/g),
  ].map(([, name]) => name);
  expect(keptLayers).not.toContain("earth");
  expect(Object.keys(JSON.parse(keptFeatures))).not.toContain("earth");
  expect(buildScript).toContain("--minzoom=7");
});

it("makes cities and towns stand out from smaller places", () => {
  const { layers } = resolveBasemapStyle("https://tiles.example.test/v4.pmtiles");
  const names = layers.find(({ id }) => id === PLACE_NAMES_LAYER_ID)!;
  if (names.type !== "symbol") throw new Error("Expected a layer of names.");
  const read = (value: unknown, type: string, place: object, zoom = 10) => {
    const { result, value: expression } = createExpression(value, {
      type,
    } as StylePropertySpecification);
    if (result !== "success") throw new Error("Invalid expression.");
    return expression.evaluate({ zoom }, { type: 1, properties: place } as never);
  };
  const [town, village, city] = [
    { kind_detail: "town", population: 120_000 },
    { kind_detail: "village" },
    { kind_detail: "city", population: 8_900_000 },
  ];
  const { "text-size": size, "symbol-sort-key": order } = names.layout!;
  for (const zoom of [8, 10, 13]) {
    expect(read(size, "number", city, zoom)).toBe(read(size, "number", town, zoom));
    expect(read(size, "number", town, zoom)).toBeGreaterThan(
      read(size, "number", village, zoom),
    );
  }
  // MapLibre places the lowest first, and leaves out names that would overlap.
  const orders = [city, town, village].map((place) => read(order, "number", place));
  expect(orders).toEqual([...orders].sort((a, b) => a - b));
  expect(new Set(orders).size).toBe(3);

  // The host has these fonts, but not Noto Sans Bold.
  const font = (place: object) => read(names.layout!["text-font"], "array", place);
  expect(font(town)).toEqual(["Noto Sans Medium"]);
  expect(font(village)).toEqual(["Noto Sans Regular"]);
  const { "text-color": color, "text-halo-width": outline } = names.paint!;
  const shade = (place: object) => String(read(color, "color", place));
  expect(shade(town)).not.toBe(shade(village));
  expect(outline).toBeGreaterThan(0);
});

it("keeps touch-screen fields at 16px so iOS does not zoom on focus", async () => {
  const css = (await readStylesCss()).replace(/\/\*.*?\*\//gs, "");
  const touch = "@media (max-width: 768px), (hover: none) and (pointer: coarse) {";
  const [, touchOnwards] = css.split(touch);
  expect(touchOnwards).toMatch(
    /\.search-input,\s*\.typed-box > input \{\s*font-size: 1rem;/,
  );
  // Any later rule for these fields would win over the touch rule, so none
  // may set its own size.
  const rules = [
    ...touchOnwards!.matchAll(
      /([^{}]*(?:\.search-input|\.typed-box > input|__input)(?![\w-])[^{}]*)\{([^}]*)\}/g,
    ),
  ];
  expect(rules.length).toBeGreaterThan(1);
  for (const [, , body] of rules) {
    expect(body).not.toMatch(/font(-size)?: (?!1rem;)/);
  }
  // Menus are see-through, so they can keep 16px on every screen.
  for (const menu of [".label-menu", ".map-key__more"]) {
    const [, body] = css.split(`\n${menu} select {`);
    expect(body!.split("}")[0]).toMatch(/font-size: 1rem;\s*opacity: 0;/);
  }
});

it("draws 16px boxes at the size of the words beside them", async () => {
  const css = await readStylesCss();
  const sizes = [
    ...css.matchAll(/--text-body: ([\d.]+)rem;[^}]*--typed-scale: ([\d.]+);/g),
  ];
  expect(sizes.map(([, body, scale]) => [body, scale])).toEqual([
    ["0.8125", "0.8125"],
    ["0.875", "0.875"],
  ]);
  expect(css).toMatch(
    /\.typed-box > input \{[^}]*width: calc\(100% \/ var\(--typed-scale\)\);[^}]*transform: scale\(var\(--typed-scale\)\);/,
  );
});

it("keeps menus tall enough to press when their row wraps", async () => {
  const menu = ":is(.inline-control-row, .map-key__row) > .label-menu:not([hidden])";
  const heights = (await readStylesCss())
    .split("}")
    .filter((rule) => rule.includes(menu))
    .map((rule) => rule.match(/min-height: (\d+)px/)?.[1]);
  expect(heights).toEqual(["24", "32"]);
});

it("gives symbols a plain version for Safari before 17.4", async () => {
  const lines = (await readStylesCss()).split("\n");
  const symbols = lines.flatMap((line, i) =>
    line.endsWith(' / "";') ? [[lines[i - 1], line.replace(' / "";', ";")]] : [],
  );
  expect(symbols.length).toBeGreaterThan(5);
  for (const [before, plain] of symbols) expect(before).toBe(plain);
});

it("doesn't let the map show through the panels", async () => {
  const css = await readStylesCss();
  expect(css).toMatch(/--bg-surface: #[0-9a-f]{6};/);
  expect(css).not.toContain("backdrop-filter");
  // About has this style, and sits on the map.
  expect(css).toMatch(/\.header-action-btn:hover[^}]*background: #[0-9a-f]{6};/);
});

it("leaves the TfL link and its note out of print", async () => {
  const [, print] = (await readStylesCss()).split("@media print");
  expect(print).toMatch(/\.tfl-check,[^{}]*\{\s*display: none !important;/);
});

it("leaves details from before the latest change out of print", async () => {
  const [, print] = (await readStylesCss()).split("@media print");
  expect(print).toMatch(/\.inspector-card--old \{\s*display: none;/);
});

it("has no text too small to read in area details", async () => {
  const css = await readStylesCss();
  const listSizes = (text: string, name: string) =>
    [...text.matchAll(new RegExp(`${name}: ([\\d.]+)rem`, "g"))].map(([, rem]) => Number(rem));
  // Every panel shares one list of sizes, so find the list that names this one.
  const [computer, phone] = [...css.matchAll(/\.inspector-card,[^{}]*\{[^}]*--text-note[^}]*/g)];
  expect(Math.min(...listSizes(computer![0], "--text-\\w+"))).toBe(0.75);
  expect(Math.min(...listSizes(phone![0], "--text-\\w+"))).toBe(0.8125);
  // A shared style may be smaller in other panels, if it takes the size set
  // here when there is one.
  const only =
    /^\.(area-answer|backup|flats-here|fold|home-line|horizon-stat|housing-metric|inspector-|leg-|listing-pill|neighbourhood-row|normal-route|other-station|shortlist-row|snap-caption|tax-metric|time-chart)/;
  const tooSmall = [...css.matchAll(/^([^\s@}][^{}]*) \{([^{}]*)/gm)].filter(
    ([, selector, body]) => only.test(selector!) && listSizes(body!, "font-size").some((rem) => rem < 0.75),
  );
  expect(tooSmall.map(([, selector]) => selector)).toEqual([]);
});

it("prints every closed section in full", async () => {
  const [, print] = (await readStylesCss()).split("@media print");
  expect(print).toMatch(/:is\(\.fold, \.backup\)::details-content \{\s*content-visibility: visible;/);
  expect(print).toContain("max-height: none !important;");
});

it("leaves controls that do nothing on paper off the printed page", async () => {
  const [, print] = (await readStylesCss()).split("@media print");
  const hidden = /([^{}]*)\{\s*display: none !important;/.exec(print!)![1]!;
  const listed = hidden.split(",").map((selector) => selector.trim());
  expect(listed).toEqual(
    expect.arrayContaining([
      ".inspector-card__actions",
      ".area-steps",
      ".school-options-btn",
      ".comparison-tray__actions",
      ".comparison-col__select",
    ]),
  );
  // An area's name is a button, so print it as plain words instead.
  expect(print).toMatch(/\.comparison-col__head::before \{\s*content: attr\(data-name\);/);
  expect(print).toMatch(
    /\.label-menu::after,\s*\.fold__summary::after \{\s*content: none !important;/,
  );
});

it("hides the rows of a closed group on screens, but not on paper", async () => {
  const screen = (await readStylesCss())
    .split("@media screen {")
    .find((css) => css.includes(".is-closed > .comparison-row--extra"))!;
  expect(screen.split("\n}")[0]).toMatch(
    /\.is-closed > \.comparison-row--extra \{\s*display: none;/,
  );
});

it("wraps whole names beside a cross that is easy to tap on phones", async () => {
  const css = await readStylesCss();
  const phone = css.split("  .comparison-col__remove {")[1];
  expect(phone).toMatch(/^\s*width: 24px;\s*height: 32px;/);
  expect(css).toMatch(
    /\n {2}\.comparison-col__select \{\s*white-space: normal;\s*overflow-wrap: anywhere;/,
  );
  expect(css).not.toMatch(/\.comparison-col__select > span \{/);
  // With three or more names, put the cross underneath to leave them room.
  expect(css).toMatch(
    /@media \(max-width: 480px\) \{\s*tr:has\(\.comparison-col ~ \.comparison-col ~ \.comparison-col\) \{\s*\.comparison-col__head \{\s*flex-direction: column;/,
  );
});

it("keeps the comparison where it was after printing", async () => {
  expect(await readStylesCss()).toMatch(
    /\.comparison-table-wrap \{[^}]*overflow-anchor: none;/,
  );
});

it("keeps the current home's name and cost off the printed page", async () => {
  const [, print] = (await readStylesCss()).split("@media print");
  expect(print).toMatch(/\.current-home \{\s*display: none !important;/);
});

it("limits heights to the part of the page that Safari's toolbars leave", async () => {
  // Safari counts vh with its toolbars hidden, so vh alone runs off the screen.
  const css = await readStylesCss();
  const fallback = /([\w-]+): [^;]*\dvh[^;]*;(?=\s*\1: [^;]*\ddvh)/g;
  expect(css.match(fallback)?.length).toBeGreaterThan(0);
  expect(css.replace(fallback, "")).not.toMatch(/\dvh/);
});

it("prints a comparison that is wider than the page inside its panel", async () => {
  const [, print] = (await readStylesCss()).split("@media print");
  expect(print).toMatch(/\.comparison-table-wrap \{\s*container-type: normal;/);
  expect(print).toMatch(/\.comparison-tray \{[^}]*min-width: min-content;/);
  // At full width, Chrome leaves the tenth column off the paper.
  expect(print).toMatch(/\.comparison-table--wide \{\s*min-width: calc\(98px/);
});

it("prints the phone layout without its floating search bar", async () => {
  const [, print] = (await readStylesCss()).split("@media print");
  const [, phone] = print!.split("@media (max-width: 768px)");
  expect(phone).toMatch(/\.mobile-top-chrome,[^{}]*\{\s*display: none !important;/);
  expect(print).toMatch(/\.comparison-tray \{\s*position: static;/);
  // Safari stretches grid boxes down the page.
  expect(print).toMatch(/\.horizon-grid \{\s*display: flex;/);
});

it("scrolls all of the Top areas drawer on a sideways phone", async () => {
  const css = await readStylesCss();
  const [, short] = css.split("(min-width: 769px) and (max-height: 500px)");
  const [rules] = short!.split("@media");
  expect(rules).toMatch(/\.shortlist-drawer \{[^}]*overflow-y: auto;/);
  expect(rules).toMatch(/\.shortlist-list \{\s*flex-shrink: 0;/);
});

it("lifts Top areas above the map key only while closed", async () => {
  // The drawer would run off the top of a sideways phone.
  expect((await readStylesCss()).replace(/\s+/g, " ")).toContain(
    "@media (max-width: 942px) { .shortlist-panel:not( .shortlist-panel--inspector-open, .shortlist-panel--expanded ) { bottom: calc(64px + var(--map-key, 0px)); }",
  );
});

it("fades the expanded Top areas while their order is out of date", async () => {
  expect((await readStylesCss()).replace(/\s+/g, " ")).toMatch(
    /\.shortlist-drawer > \.comparison-table-wrap\[aria-busy="true"\] \{ opacity: 0\.5;/,
  );
});
