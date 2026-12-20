const LANE_ORDER = [
  "connection-fast",
  "conversation-fast",
  "speech-fast",
  "conversation-sqlite",
  "core",
  "ui",
  "desktop",
  "mobile",
  "desktop-rust",
  "mobile-rust",
  "tooling",
];

export function createChangedTestPlan(inputPaths) {
  const paths = [...new Set(inputPaths.map(normalizePath).filter(Boolean))].sort();
  const lanes = new Set();
  const nativeScenarios = new Set();
  const nativeReasonPaths = new Map();
  const recommendNative = (scenario, path) => {
    nativeScenarios.add(scenario);
    const pathsForScenario = nativeReasonPaths.get(scenario) ?? [];
    pathsForScenario.push(path);
    nativeReasonPaths.set(scenario, pathsForScenario);
  };

  for (const path of paths) {
    const isConversation = conversationPath(path);
    const isConnection = connectionPath(path);
    const isSpeech = speechPath(path);

    if (isConversation) lanes.add("conversation-fast");
    if (isConnection) lanes.add("connection-fast");
    if (isSpeech) lanes.add("speech-fast");
    if (path.startsWith("crates/conversation-store/")) {
      lanes.add("conversation-sqlite");
    }
    if (path.startsWith("packages/ui/")) lanes.add("ui");
    if (path.startsWith("packages/core/") && !isConversation && !isConnection && !isSpeech) {
      lanes.add("core");
    }
    if (
      path.startsWith("apps/desktop/src/")
      || path.startsWith("apps/desktop/tests/")
    ) {
      if (!isConversation && !isConnection && !isSpeech) lanes.add("desktop");
    }
    if (
      path.startsWith("apps/mobile/src/")
      || path.startsWith("apps/mobile/tests/")
    ) {
      if (!isConversation && !isConnection && !isSpeech) lanes.add("mobile");
    }
    if (path.startsWith("apps/desktop/src-tauri/") && !isSpeech) {
      lanes.add("desktop-rust");
    }
    if (
      path.startsWith("apps/mobile/src-tauri/")
      || path.startsWith("crates/tauri-plugin-local-audio/")
    ) {
      if (!isSpeech) lanes.add("mobile-rust");
    }
    if (
      path.startsWith("scripts/")
      || path.startsWith("docs/")
      || path === "package.json"
      || path === "pnpm-lock.yaml"
      || path === "pnpm-workspace.yaml"
    ) {
      lanes.add("tooling");
    }

    if (nativeConnectionBoundary(path)) {
      recommendNative("connection", path);
    }
    if (nativeSpeechBoundary(path)) {
      recommendNative("speech", path);
    }
  }

  if (paths.length > 0 && lanes.size === 0) {
    lanes.add("tooling");
  }

  return {
    paths,
    lanes: LANE_ORDER.filter((lane) => lanes.has(lane)),
    nativeScenarios: [
      "connection",
      "speech",
    ].filter((scenario) => nativeScenarios.has(scenario)),
    nativeReasons: [...nativeReasonPaths.entries()].map(([scenario, scenarioPaths]) => {
      const examples = scenarioPaths.slice(0, 2).join(", ");
      const additional = scenarioPaths.length > 2
        ? ` (+${scenarioPaths.length - 2} more)`
        : "";
      return `${scenario}: ${scenarioPaths.length} owning-boundary path(s): ${examples}${additional}`;
    }),
  };
}

function normalizePath(path) {
  return String(path).trim().replaceAll("\\", "/").replace(/^\.\//u, "");
}

function conversationPath(path) {
  return path.startsWith("packages/core/src/conversation")
    || path.startsWith("packages/core/tests/conversation")
    || /conversation|workspace/iu.test(path)
      && (
        path.startsWith("apps/desktop/src/")
        || path.startsWith("apps/desktop/tests/")
        || path.startsWith("apps/mobile/src/")
        || path.startsWith("apps/mobile/tests/")
      );
}

function connectionPath(path) {
  return /deviceEnrollment|device-enrollment|DeviceAccess|connection|pairing|deep-link|credential/iu.test(path);
}

function speechPath(path) {
  return path.startsWith("packages/core/src/speech/")
    || path.startsWith("packages/core/tests/local-tts")
    || path.startsWith("crates/local-speech/")
    || path.startsWith("crates/tauri-plugin-local-audio/")
    || /localSpeech|local-speech|speechEngine|speech-engine/iu.test(path);
}

function nativeConnectionBoundary(path) {
  return connectionPath(path)
    && (
      path.includes("src-tauri")
      || path.includes("tauri.conf")
      || path.includes("ios-device")
      || path.includes("native-app-e2e")
    );
}

function nativeSpeechBoundary(path) {
  return speechPath(path)
    && (
      path.includes("src-tauri")
      || path.startsWith("crates/local-speech/")
      || path.startsWith("crates/tauri-plugin-local-audio/")
    );
}
