import { useState } from "react";
import FineTuneCard, { type FineTuneState } from "../primitives/FineTuneCard.js";
import { fineTuneDraft, type ParsedFineTune } from "./parseFineTune.js";

/** A proposal editor. Its only action is to populate the unsent composer. */
export function BeautifulFineTune({ data, onDraft, touchFriendly = false }: {
  data: ParsedFineTune;
  onDraft?: (draft: string) => void | Promise<void>;
  touchFriendly?: boolean;
}) {
  const [selection, setSelection] = useState<FineTuneState>();
  return <div className="flex w-full flex-col items-start gap-2">
    <FineTuneCard
      fields={data.fields}
      options={data.options}
      labels={{
        title: data.title,
        layout: "Layout",
        type: data.optionLabel,
        placeholder: "Choose option",
        adjust: "Adjust",
        edited: "Adjusted",
      }}
      onChange={setSelection}
      touchFriendly={touchFriendly}
    />
    {onDraft ? <button
      type="button"
      disabled={!selection}
      onClick={() => {
        if (selection) void onDraft(fineTuneDraft(data, selection));
      }}
      className={`rounded-control bg-accent-tint px-3 text-[12px] font-medium text-accent-ink enabled:hover:bg-accent/20 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent disabled:opacity-50 ${touchFriendly ? "min-h-11" : "min-h-8"}`}
    >Add settings to draft</button> : null}
    <p className="text-[11px] text-ink-3">Changes take effect only after you send the draft.</p>
  </div>;
}
