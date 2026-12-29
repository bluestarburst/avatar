import { useState, type ReactNode } from "react";
import { Sparkles } from "lucide-react";
import { Button, SettingsRow, SettingsSection } from "@assistant/ui";

// Raise the version when the disclosure below changes in substance, so people are asked again.
const consentKey = (accountId: string) => `assistant.mobile.ai-consent.v1:${accountId}`;

function readConsent(accountId: string): boolean {
  try { return Boolean(globalThis.localStorage?.getItem(consentKey(accountId))); } catch { return false; }
}

function writeConsent(accountId: string, agreed: boolean): void {
  try {
    if (agreed) globalThis.localStorage?.setItem(consentKey(accountId), new Date().toISOString());
    else globalThis.localStorage?.removeItem(consentKey(accountId));
  } catch { /* Without storage the choice lasts until the app closes, then we ask again. */ }
}

/**
 * Asks before anything can reach a cloud AI provider (App Store guideline 5.1.2(i)).
 * The app, and so its connection to the computer, is not mounted until the person agrees.
 */
export function AiConsentGate({ accountId, accountControl, children }: {
  accountId: string;
  accountControl: ReactNode;
  children(accountControl: ReactNode): ReactNode;
}) {
  const [choice, setChoice] = useState(() => ({ accountId, agreed: readConsent(accountId) }));
  const agreed = choice.accountId === accountId ? choice.agreed : readConsent(accountId);
  const choose = (next: boolean) => { writeConsent(accountId, next); setChoice({ accountId, agreed: next }); };

  if (agreed) return children(<>
    {accountControl}
    <SettingsSection title="AI data sharing" icon={Sparkles}>
      <SettingsRow title="Sharing with AI providers is allowed" description="If you turn this off, Avatar stops on this device until you allow it again."
        control={<Button variant="outline" size="sm" onClick={() => choose(false)}>Turn off</Button>} />
    </SettingsSection>
  </>);

  return <main className="h-dvh overflow-y-auto bg-background text-foreground">
    <div className="mx-auto flex min-h-full w-full max-w-md flex-col justify-center gap-6 px-6 pb-[max(1.5rem,env(safe-area-inset-bottom))] pt-[max(1.5rem,env(safe-area-inset-top))]">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Allow Avatar to share data with AI providers?</h1>
        <p className="mt-3 text-sm leading-6 text-muted-foreground">Your computer runs Avatar and answers with the AI model chosen there.</p>
      </div>
      <dl className="grid gap-4 text-sm leading-6">
        <div>
          <dt className="font-medium">Who receives it</dt>
          <dd className="text-muted-foreground">With a cloud model, the AI provider connected on your computer, such as OpenAI, Anthropic, Google, OpenRouter or Nous Research. With a local model, your messages are processed on your own computer.</dd>
        </div>
        <div>
          <dt className="font-medium">What is sent</dt>
          <dd className="text-muted-foreground">Your messages, including the text of what you say in calls, and the context needed to answer. That can include earlier messages, memory, files and results from tools.</dd>
        </div>
        <div>
          <dt className="font-medium">How it is used</dt>
          <dd className="text-muted-foreground">To answer you. The provider handles it under its own terms and privacy policy.</dd>
        </div>
      </dl>
      <div className="grid gap-2">
        <Button className="min-h-11 w-full" onClick={() => choose(true)}>Allow and continue</Button>
        <p className="text-center text-xs text-muted-foreground">Avatar cannot chat on this device without this. You can turn it off later in Settings → Account.</p>
      </div>
      {accountControl}
    </div>
  </main>;
}
