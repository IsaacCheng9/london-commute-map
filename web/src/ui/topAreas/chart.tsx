/** Chart commute against total cost, in place of the list. */
import { memo, useLayoutEffect, useRef } from "react";
import { Explain } from "../explain";
import "./chart.css";
import { drawChart, findDot } from "./chartCanvas";
import { describeDeal, type ChartFigures } from "./chartFigures";
import { CHART_NOTE } from "./deals";
import { Row } from "./list";

/** Drawn again only for new figures, as the list redraws far more often. */
export const Chart = memo(function Chart({
  figures,
  selectedHexId,
  onPick,
}: {
  /** Nothing until the chart is first on screen with a map behind it. */
  readonly figures: ChartFigures | undefined;
  readonly selectedHexId: string | null;
  readonly onPick: (h3Index: string) => void;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  useLayoutEffect(() => {
    if (!figures) return;
    const canvas = canvasRef.current!;
    // This reports the size at once too, which draws the new figures.
    const sizes = new ResizeObserver(() => drawChart(canvas, figures));
    sizes.observe(canvas);
    return () => sizes.disconnect();
  }, [figures]);
  return (
    <div className="cost-chart">
      <p className="cost-chart__summary" role="status">
        {figures?.summary}
      </p>
      <div hidden={figures?.dots.length === 0}>
        <p className="cost-chart__y">
          Total Monthly Cost
          <Explain name="this chart" note={CHART_NOTE} />
        </p>
        {/* The list below gives keys and screen readers the same areas. */}
        <canvas
          ref={canvasRef}
          role="img"
          aria-label={figures && `Commute against cost. ${figures.summary}`}
          onClick={({ currentTarget, nativeEvent }) => {
            const press = nativeEvent as PointerEvent;
            const dot = figures && findDot(currentTarget, figures, press);
            if (dot) onPick(dot.h3Index);
          }}
        />
        <p className="cost-chart__x">{figures?.xLabel}</p>
        <p className="cost-chart__count">{figures?.count}</p>
        <ol className="shortlist-list" aria-label="Best deals">
          {figures?.deals.map((deal, i, deals) => (
            <Row
              key={deal.h3Index}
              rank={i + 1}
              row={describeDeal(deal, deals[i - 1])}
              isSelected={deal.h3Index === selectedHexId}
              onPick={() => onPick(deal.h3Index)}
            />
          ))}
        </ol>
      </div>
    </div>
  );
});
