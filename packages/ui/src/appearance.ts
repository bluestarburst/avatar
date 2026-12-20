export type AppearancePreference = "system" | "light" | "dark";

const storageKey = "assistant-theme";
const subscribers = new Set<() => void>();
let preference: AppearancePreference = "system";
let initialized = false;
let systemTheme: MediaQueryList | undefined;

function readPreference(): AppearancePreference {
  try {
    const saved = localStorage.getItem(storageKey);
    return saved === "light" || saved === "dark" ? saved : "system";
  } catch {
    return "system";
  }
}

function applyAppearance(): void {
  const dark = preference === "dark" || (preference === "system" && systemTheme?.matches === true);
  document.documentElement.classList.toggle("dark", dark);
  document.documentElement.style.colorScheme = dark ? "dark" : "light";
  for (const subscriber of subscribers) subscriber();
}

/** Presentation preference only, shared by the chat and avatar WebViews. */
export function initializeAppearance(): void {
  if (initialized) return;
  initialized = true;
  preference = readPreference();
  systemTheme = window.matchMedia("(prefers-color-scheme: dark)");
  systemTheme.addEventListener("change", () => {
    if (preference === "system") applyAppearance();
  });
  window.addEventListener("storage", event => {
    if (event.key !== storageKey && event.key !== null) return;
    preference = readPreference();
    applyAppearance();
  });
  applyAppearance();
}

export function getAppearancePreference(): AppearancePreference {
  initializeAppearance();
  return preference;
}

export function getAppearanceTheme(): "light" | "dark" {
  initializeAppearance();
  return document.documentElement.classList.contains("dark") ? "dark" : "light";
}

export function setAppearancePreference(value: AppearancePreference): void {
  initializeAppearance();
  preference = value;
  try { localStorage.setItem(storageKey, value); } catch { /* Keep the choice for this session. */ }
  applyAppearance();
}

export function subscribeAppearance(listener: () => void): () => void {
  initializeAppearance();
  subscribers.add(listener);
  return () => { subscribers.delete(listener); };
}

const chatDiagnosticsStorageKey = "assistant.chatDiagnostics";
const chatDiagnosticsSubscribers = new Set<() => void>();
let chatDiagnosticsFallback = false;
let chatDiagnosticsUseFallback = false;
let chatDiagnosticsListening = false;

function ensureChatDiagnosticsStorageListener(): void {
  if (chatDiagnosticsListening || typeof window === "undefined") return;
  chatDiagnosticsListening = true;
  window.addEventListener("storage", event => {
    if (event.key !== chatDiagnosticsStorageKey && event.key !== null) return;
    chatDiagnosticsUseFallback = false;
    chatDiagnosticsFallback = readChatDiagnosticsPreference();
    for (const subscriber of chatDiagnosticsSubscribers) subscriber();
  });
}

function readChatDiagnosticsPreference(): boolean {
  if (chatDiagnosticsUseFallback) return chatDiagnosticsFallback;
  try {
    if (typeof localStorage === "undefined") return chatDiagnosticsFallback;
    return localStorage.getItem(chatDiagnosticsStorageKey) === "1";
  } catch {
    return chatDiagnosticsFallback;
  }
}

/** Device-local preference to show tokens/sec, host, and engine/model in chat and profile views. */
export function getChatDiagnosticsPreference(): boolean {
  ensureChatDiagnosticsStorageListener();
  return readChatDiagnosticsPreference();
}

export function setChatDiagnosticsPreference(enabled: boolean): void {
  ensureChatDiagnosticsStorageListener();
  chatDiagnosticsFallback = enabled;
  try {
    if (typeof localStorage === "undefined") {
      chatDiagnosticsUseFallback = true;
    } else {
      localStorage.setItem(chatDiagnosticsStorageKey, enabled ? "1" : "0");
      chatDiagnosticsUseFallback = false;
    }
  } catch {
    chatDiagnosticsUseFallback = true;
  }
  for (const subscriber of chatDiagnosticsSubscribers) subscriber();
}

export function subscribeChatDiagnostics(listener: () => void): () => void {
  ensureChatDiagnosticsStorageListener();
  chatDiagnosticsSubscribers.add(listener);
  return () => { chatDiagnosticsSubscribers.delete(listener); };
}
