import "@fontsource-variable/inter";
import "@fontsource-variable/jetbrains-mono";
import "./mobile.css";
import { createRoot } from "react-dom/client";
import { MobileApp } from "./MobileApp.js";
import { ChatPreview, type ChatPreviewScenario } from "./chatPreview.js";

document.documentElement.classList.toggle("dark", matchMedia("(prefers-color-scheme: dark)").matches);

const scenario = new URLSearchParams(location.search).get("scenario") as ChatPreviewScenario | null;

createRoot(document.querySelector("#app")!).render(scenario ? <ChatPreview scenario={scenario} /> : <MobileApp authSession={{
  account: { uid: "preview", email: "preview@example.invalid", displayName: "Preview" },
  principalId: "preview",
  auth: { getAssertion: async () => "preview" },
}} />);
