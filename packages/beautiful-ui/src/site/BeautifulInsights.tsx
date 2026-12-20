import InsightCards, { type InsightPage } from "../primitives/InsightCards.js";
import type { ParsedInsight, ParsedInsights } from "./parseInsights.js";

function MetricCard({ insight }: { insight: ParsedInsight }) {
  const points = insight.points;
  const low = points ? Math.min(...points) : 0;
  const high = points ? Math.max(...points) : 0;
  const span = high - low || 1;
  const polyline = points?.map((value, index) => {
    const x = 8 + (index / (points.length - 1)) * 284;
    const y = high === low ? 44 : 72 - ((value - low) / span) * 56;
    return `${x},${y}`;
  }).join(" ");

  return <div className="rounded-card bg-surface p-4 text-ink shadow-hairline">
    <p className="text-[11.5px] font-medium text-ink-2">{insight.metricLabel}</p>
    <p className="mt-1 break-words text-[26px] font-semibold tracking-[-0.03em] tabular-nums">{insight.metricValue}</p>
    {points ? <svg role="img" aria-label={`${insight.metricLabel} trend across ${points.length} supplied values`} viewBox="0 0 300 88" className="mt-3 h-[88px] w-full overflow-visible rounded-control bg-inset" preserveAspectRatio="none">
      <polyline points={polyline} fill="none" stroke="var(--accent)" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" vectorEffect="non-scaling-stroke" />
    </svg> : null}
    {insight.detail ? <p className="mt-2 text-[11.5px] leading-relaxed text-ink-3">{insight.detail}</p> : null}
  </div>;
}

export function BeautifulInsights({ data }: { data: ParsedInsights }) {
  const pages: InsightPage[] = data.items.map((item, index) => ({
    key: `insight-${index}`,
    prose: item.summary,
    Card: () => <MetricCard insight={item} />,
  }));
  return <InsightCards pages={pages} labels={{ title: data.title }} compact />;
}
