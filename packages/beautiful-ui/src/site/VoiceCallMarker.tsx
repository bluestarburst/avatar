import { ChevronRight, Phone } from "lucide-react";

/** "Voice call lasted 3m 12s", centered between the messages around it. Opens what was said. */
export function VoiceCallMarker({ callId, text, onOpen, touchFriendly = false }: {
  callId: string;
  text: string;
  onOpen?(): void;
  touchFriendly?: boolean;
}) {
  const content = <>
    <Phone aria-hidden="true" className="size-3 shrink-0" />
    <span>{text}</span>
    {onOpen ? <ChevronRight aria-hidden="true" className="size-3.5 shrink-0" /> : null}
  </>;
  const row = `inline-flex items-center gap-1.5 rounded-full px-3 py-1 ${touchFriendly ? "min-h-11" : ""}`;
  return <div className="flex w-full justify-center py-1 text-center text-xs text-ink-2">
    {onOpen ? <button type="button" data-voice-call={callId} onClick={onOpen} aria-label={`${text}. Open transcript`}
      className={`${row} cursor-pointer outline-none transition-colors hover:bg-hover hover:text-ink focus-visible:ring-2`}
    >{content}</button> : <span className={row}>{content}</span>}
  </div>;
}
