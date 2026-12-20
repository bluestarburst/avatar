const POLL_INTERVAL_MS = 25;

export function signalOwnedNativeProcess(
  child,
  signal,
  {
    platform = process.platform,
    processKill = process.kill.bind(process),
  } = {},
) {
  if (!Number.isSafeInteger(child.pid) || child.pid <= 0) {
    return;
  }
  try {
    if (platform === "win32") {
      child.kill(signal);
    } else {
      // The launcher created this exact process group with `detached: true`.
      // A negative, validated PID targets only that owned group.
      processKill(-child.pid, signal);
    }
  } catch (error) {
    if (!processGroupIsGoneOrNoLongerOwned(child, error)) throw error;
  }
}

export function ownedNativeProcessIsRunning(
  child,
  {
    platform = process.platform,
    processKill = process.kill.bind(process),
  } = {},
) {
  if (!Number.isSafeInteger(child.pid) || child.pid <= 0) {
    return false;
  }
  if (platform === "win32") {
    return child.exitCode === null && child.signalCode === null;
  }
  try {
    processKill(-child.pid, 0);
    return true;
  } catch (error) {
    if (processGroupIsGoneOrNoLongerOwned(child, error)) return false;
    if (error?.code === "EPERM") {
      // Darwin can report EPERM for a just-retired detached group before Node
      // publishes the direct child's exit fields. Probe the exact positive PID
      // to distinguish that race from a still-live owned child.
      try {
        processKill(child.pid, 0);
        return true;
      } catch (directError) {
        if (directError?.code === "ESRCH") return false;
        if (
          directError?.code === "EPERM"
          && (child.exitCode !== null || child.signalCode !== null)
        ) {
          return false;
        }
        throw directError;
      }
    }
    throw error;
  }
}

export async function stopOwnedNativeProcess(
  child,
  {
    platform = process.platform,
    processKill = process.kill.bind(process),
    gracefulTimeoutMs = 5_000,
    forceTimeoutMs = 5_000,
  } = {},
) {
  if (!ownedNativeProcessIsRunning(child, { platform, processKill })) {
    return;
  }
  signalOwnedNativeProcess(child, "SIGTERM", { platform, processKill });
  if (await waitUntilStopped(child, gracefulTimeoutMs, { platform, processKill })) {
    return;
  }
  signalOwnedNativeProcess(child, "SIGKILL", { platform, processKill });
  if (!await waitUntilStopped(child, forceTimeoutMs, { platform, processKill })) {
    throw new Error("owned native app process group did not stop");
  }
}

async function waitUntilStopped(child, timeoutMs, options) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!ownedNativeProcessIsRunning(child, options)) return true;
    await new Promise((resolvePromise) => setTimeout(resolvePromise, POLL_INTERVAL_MS));
  }
  return !ownedNativeProcessIsRunning(child, options);
}

function processGroupIsGoneOrNoLongerOwned(child, error) {
  if (error?.code === "ESRCH") {
    return true;
  }
  // On Darwin, a process-group probe can race the direct child's exit and
  // report EPERM instead of ESRCH while the final kernel bookkeeping drains.
  // Only accept that result after Node has independently observed this exact
  // owned child exit; EPERM for a live child remains a hard failure.
  return error?.code === "EPERM"
    && (child.exitCode !== null || child.signalCode !== null);
}
