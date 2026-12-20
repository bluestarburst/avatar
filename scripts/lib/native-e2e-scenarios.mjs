export const NATIVE_E2E_SCENARIOS = Object.freeze(["connection", "harness-fleet"]);

export function resolveNativeE2eScenario(argv, env = process.env) {
  const explicit = argv.find((argument) => argument.startsWith("--scenario="))
    ?.slice("--scenario=".length)
    .trim();
  const scenario = explicit || env.ASSISTANT_NATIVE_APP_E2E_SCENARIO || "connection";
  if (!NATIVE_E2E_SCENARIOS.includes(scenario)) {
    throw new Error(
      `Unsupported native E2E scenario "${scenario}". Expected one of: ${NATIVE_E2E_SCENARIOS.join(", ")}`,
    );
  }
  return scenario;
}

export function nativeE2eScenarioConfig(scenario) {
  return {
    scenario,
    requiresAgent: scenario !== "connection",
    requiresHarness: scenario === "harness-fleet",
    defaultTimeoutMs: scenario === "connection" ? 180_000 : 420_000,
  };
}

/** Version the deterministic Hermes stub reports in native E2E. */
export const DETERMINISTIC_E2E_HERMES_VERSION = "0.19.0";
