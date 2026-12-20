import type { ReactNode } from "react";

export function AppShell({ sidebar, children }: { sidebar: ReactNode; children: ReactNode }) {
  return (
    <div className="safe-area-shell flex h-svh min-h-0 gap-0 bg-canvas p-2.5 font-sans text-ink">
      <div className="hidden min-h-0 shrink-0 md:block">
        {sidebar}
      </div>
      <main className="min-h-0 min-w-0 flex-1 overflow-hidden rounded-window border border-line bg-page text-ink">
        {children}
      </main>
    </div>
  );
}
