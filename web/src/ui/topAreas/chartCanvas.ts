/** Draw the chart's dots, and find the one that someone presses. */
import type { ChartFigures } from "./chartFigures";
import type { ChartDot } from "./deals";

/** Leave room for the costs on the left, and the minutes below. */
const LEFT = 42;
const RIGHT = 12;
const TOP = 8;
const BOTTOM = 20;
const DEAL_RADIUS = 9;

/** Fit the costs and minutes to the size that the canvas has on screen. */
function getScales(
  { clientWidth, clientHeight }: HTMLCanvasElement,
  { dots, maxMins }: ChartFigures,
) {
  const costs = Float64Array.from(dots, ({ gbp }) => gbp).sort();
  const [low, high] = [costs[0]!, costs.at(-1)!];
  const step = high - low > 3000 ? 1000 : 500;
  const min = Math.floor(low / step) * step;
  const max = Math.floor(high / step + 1) * step;
  const width = clientWidth - LEFT - RIGHT;
  const height = clientHeight - TOP - BOTTOM;
  return {
    step,
    min,
    max,
    width,
    toX: (mins: number) => LEFT + (mins / maxMins) * width,
    toY: (gbp: number) =>
      clientHeight - BOTTOM - ((gbp - min) / (max - min)) * height,
  };
}

export function drawChart(
  canvas: HTMLCanvasElement,
  figures: ChartFigures,
): void {
  const { clientWidth, clientHeight } = canvas;
  const { dots, deals, maxMins } = figures;
  // It has no width while the list shows instead.
  if (clientWidth === 0 || dots.length === 0) return;
  canvas.width = clientWidth * devicePixelRatio;
  canvas.height = clientHeight * devicePixelRatio;
  const context = canvas.getContext("2d")!;
  context.scale(devicePixelRatio, devicePixelRatio);
  const style = getComputedStyle(canvas);
  const setColour = (name: string) =>
    (context.fillStyle = style.getPropertyValue(`--${name}`));
  const { step, min, max, width, toX, toY } = getScales(canvas, figures);

  context.font = `11px ${style.fontFamily}`;
  context.textBaseline = "middle";
  context.textAlign = "right";
  setColour("ink-secondary");
  for (let gbp = min; gbp <= max; gbp += step) {
    context.fillRect(LEFT, toY(gbp), width, 0.25);
    context.fillText(
      `\u00a3${gbp.toLocaleString("en-GB")}`,
      LEFT - 5,
      toY(gbp),
    );
  }
  context.textAlign = "center";
  for (let mins = 0; mins <= maxMins; mins += maxMins > 60 ? 20 : 10) {
    context.fillText(String(mins), toX(mins), clientHeight - 7);
  }
  // Let dots build up, so that crowded parts look darker.
  context.globalAlpha = 0.5;
  for (const { mins, gbp } of dots) {
    context.fillRect(toX(mins) - 1.25, toY(gbp) - 1.25, 2.5, 2.5);
  }
  context.globalAlpha = 1;
  deals.forEach(({ mins, gbp }, i) => {
    setColour("accent-primary");
    context.beginPath();
    context.arc(toX(mins), toY(gbp), DEAL_RADIUS, 0, Math.PI * 2);
    context.fill();
    setColour("bg-card");
    context.fillText(String(i + 1), toX(mins), toY(gbp));
  });
}

/** Find the dot under a mouse, or the deal nearest to a finger. */
export function findDot(
  canvas: HTMLCanvasElement,
  figures: ChartFigures,
  { offsetX, offsetY, pointerType }: PointerEvent,
): ChartDot | undefined {
  const { dots, deals } = figures;
  const { toX, toY } = getScales(canvas, figures);
  const isMouse = pointerType === "mouse";
  // Deals come first, as they are drawn over the other dots.
  const [near] = [deals, isMouse ? dots : []].flatMap((group) =>
    group
      .map((dot) => ({
        dot,
        away: Math.hypot(toX(dot.mins) - offsetX, toY(dot.gbp) - offsetY),
      }))
      .filter(({ away }) => !isMouse || away <= DEAL_RADIUS)
      .sort((a, b) => a.away - b.away),
  );
  return near?.dot;
}
