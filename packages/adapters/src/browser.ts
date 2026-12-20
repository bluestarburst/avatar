// Browser-safe adapter boundary. Keep Node installers and command runners out
// of Tauri WebViews; native setup is exposed through typed IPC instead.
export * from "./harnessAdapter.js";
export * from "./hermes/managementAdapter.js";
export * from "./hermes/jobsApi.js";
export * from "./hermes/featureCapabilities.js";
export * from "./hermes/dashboardManagement.js";
export type { HermesDiscordGateway, HermesDiscordStatus, HermesDiscordConfiguration } from "./hermes/discordGateway.js";
export * from "./hermes/commandExecutor.js";
export * from "./hermes/jobMigrationCoordinator.js";
export * from "./hermes/remoteManagementAdapter.js";
export * from "./hermes/modelCatalog.js";
export * from "./hermes/llamacppEngine.js";
export * from "./hermes/acpPermissionLifecycle.js";
