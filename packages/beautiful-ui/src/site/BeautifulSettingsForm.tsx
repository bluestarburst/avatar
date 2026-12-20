import SettingsFormCard from "../primitives/SettingsFormCard.js";
import { settingsFormDraft, type SettingsFormData } from "./parseSettingsForm.js";

/** Renders an inline settings inspection or form card; form actions only populate the composer draft. */
export function BeautifulSettingsForm({
  data,
  onDraft,
  touchFriendly = false,
}: {
  data: SettingsFormData;
  onDraft?: (draft: string) => void | Promise<void>;
  touchFriendly?: boolean;
}) {
  return (
    <SettingsFormCard
      data={data}
      touchFriendly={touchFriendly}
      onSubmit={data.mode === "form" && onDraft
        ? (values) => onDraft(settingsFormDraft(data, values))
        : undefined}
    />
  );
}
