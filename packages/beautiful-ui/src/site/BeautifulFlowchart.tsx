import Flowchart, { type StepNode } from "../primitives/Flowchart.js";
import type { ParsedFlowchart } from "./parseFlowchart.js";

const FLOW_HUE = "#9a5cff";

export function BeautifulFlowchart({ data }: { data: ParsedFlowchart }) {
  const steps: StepNode[] = data.steps.map((step, index) => ({
    id: `step-${index}`,
    row: index,
    x: 0.5,
    w: 300,
    kind: { label: step.kind ?? `Step ${index + 1}`, hue: FLOW_HUE },
    hue: FLOW_HUE,
    title: step.title,
    caption: step.detail,
  }));
  const edges = steps.slice(1).map((step, index) => ({ from: steps[index].id, to: step.id }));
  return <figure className="w-full max-w-[560px]">
    <figcaption className="mb-2 text-[13px] font-semibold text-ink">{data.title}</figcaption>
    <Flowchart steps={steps} edges={edges} readOnly />
  </figure>;
}
