import { useEffect, useState } from "react";
import { Dialog, DialogBody, DialogDescription, DialogHeader, DialogPopup, DialogTitle } from "../design/index.js";
import { emitTo, listen } from "@tauri-apps/api/event";
import { OnlineProviders } from "../settings/OnlineProviders.js";
import { ProviderPages } from "../settings/ProviderPages.js";
import { SetupNotifications } from "./SetupNotifications.js";
import { AppToastRegion } from "../appToasts.js";
import { SetupActivity } from "./SetupActivity.js";
import { TauriHermesHarnessAdapter, isTauriEnvironment } from "../tauriBridge.js";
import { setupVisibilityEvent, useNativeSetup } from "../useNativeSetup.js";

/** Observes one native owner; mounting a UI or signing in never starts an installer. */
export function NativeSetupNotice({ onConfigureModels }: { onConfigureModels?(): void } = {}) {
  const [modelsOpen, setModelsOpen] = useState(false);
  const [harness, setHarness] = useState<{ manageModels: TauriHermesHarnessAdapter["manageModels"] }>();
  const openModels = () => {
    setHarness(current => {
      if (current) return current;
      const adapter = new TauriHermesHarnessAdapter(() => undefined);
      return { manageModels: command => adapter.manageModels(command) };
    });
    setModelsOpen(true);
  };
  // Avatar opens this existing settings surface in the main window, where its
  // native bounds can accommodate forms. No model or credentials cross events.
  useEffect(() => {
    if (onConfigureModels || !isTauriEnvironment()) return;
    let active = true, stop: (() => void) | undefined;
    void listen("assistant://open-model-settings", () => { if (active) openModels(); })
      .then(value => { if (active) stop = value; else value(); }).catch(() => undefined);
    return () => { active = false; stop?.(); };
  }, [onConfigureModels]);
  const { setup, download, modelDownload, retry, retrying, retryError } = useNativeSetup();
  const [hidden, setHidden] = useState(false);
  useEffect(() => {
    if (!isTauriEnvironment() || import.meta.env.VITE_ASSISTANT_E2E === "1") return;
    let active = true;
    let stop: (() => void) | undefined;
    void listen<boolean>(setupVisibilityEvent, ({ payload }) => { if (active) setHidden(payload); })
      .then(value => { if (active) stop = value; else value(); }).catch(() => undefined);
    return () => { active = false; stop?.(); };
  }, []);
  const hide = () => {
    setHidden(true);
    void emitTo({ kind: "Any" }, setupVisibilityEvent, true).catch(() => undefined);
  };
  const error = setup?.state === "error" || Boolean(retryError);
  const visible = !hidden && (setup?.state === "running" || error);
  return <><AppToastRegion />{!hidden ? <SetupNotifications setup={setup} /> : null}{visible ? <SetupActivity logs={[]} setup={setup}
    download={download} modelDownload={modelDownload} onDismiss={hide}
    onConfigureModels={error ? onConfigureModels ?? openModels : undefined}
    onRetry={retry} retrying={retrying} retryError={retryError} /> : null}
    {/* disablePointerDismissal: nested selects portal outside the dialog popup;
        outside-press / focus-out must not dismiss while choosing a provider or model.
        Escape and the close button still close. */}
    <Dialog open={modelsOpen} disablePointerDismissal onOpenChange={setModelsOpen}>
      <DialogPopup size="lg" closeLabel="Close online services">
        <DialogHeader>
          <DialogTitle>Online services</DialogTitle>
          <DialogDescription>Connect a service, then retry setup. Most services charge for use.</DialogDescription>
        </DialogHeader>
        <DialogBody className="min-w-0">{harness ? <ProviderPages><OnlineProviders manageModels={harness.manageModels} /></ProviderPages> : null}</DialogBody>
      </DialogPopup>
    </Dialog>
  </>;

}
