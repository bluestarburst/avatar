import { useRef, type ReactNode } from "react";
import { useMobileKeyboardViewport } from "./useMobileKeyboardViewport.js";

/** Sign-in uses the same keyboard viewport as chat, without mounting a client. */
export function MobileAuthViewport({ children }: { children: ReactNode }) {
  const shellRef = useRef<HTMLDivElement>(null);
  useMobileKeyboardViewport(shellRef, { revealFocusedField: true });
  return <div ref={shellRef} className="mobile-app-viewport">{children}</div>;
}
