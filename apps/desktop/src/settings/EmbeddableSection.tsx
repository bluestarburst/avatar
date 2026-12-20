import type { ReactNode } from "react";
import type { LucideIcon } from "lucide-react";
import { SettingsRow, SettingsSection } from "../design/index.js";

/**
 * A settings card on its own, or a titled run of rows when it sits inside
 * another card (the single "This computer" section), so one heading owns the group.
 */
export function EmbeddableSection({ embedded = false, title, description, icon, "aria-label": ariaLabel, children }: {
  embedded?: boolean; title: string; description?: string; icon?: LucideIcon; "aria-label"?: string; children?: ReactNode;
}) {
  if (!embedded) return <SettingsSection title={title} description={description} icon={icon} aria-label={ariaLabel}>{children}</SettingsSection>;
  return <>
    <SettingsRow role="group" aria-label={ariaLabel ?? title} title={title} description={description} />
    {children}
  </>;
}
