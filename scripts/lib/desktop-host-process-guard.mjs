const ASSISTANT_DESKTOP_PROCESS_PATTERN =
  /^\d+\s+(?:.*\/)?assistant-desktop$/u;

export function findCompetingDesktopHosts(processTable) {
  return processTable
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => ASSISTANT_DESKTOP_PROCESS_PATTERN.test(line))
    .map((line) => ({
      line,
      processId: line.match(/^(\d+)/u)?.[1] ?? "unknown",
    }));
}

export function competingDesktopHostMessage(competingHosts) {
  const processIds = competingHosts
    .map(({ processId }) => processId)
    .join(", ");
  return (
    `Another Assistant desktop host is already running (PID ${processIds}). `
    + "Quit it before starting the native debug host so one durable device identity "
    + "cannot be served by competing pairing identities."
  );
}
