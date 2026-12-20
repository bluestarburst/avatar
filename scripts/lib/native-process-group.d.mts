import type { ChildProcess } from "node:child_process";

type NativeProcessOptions = {
  platform?: NodeJS.Platform;
  processKill?: (pid: number, signal?: NodeJS.Signals | 0) => boolean;
};

export function signalOwnedNativeProcess(
  child: ChildProcess,
  signal: NodeJS.Signals,
  options?: NativeProcessOptions,
): void;

export function ownedNativeProcessIsRunning(
  child: ChildProcess,
  options?: NativeProcessOptions,
): boolean;

export function stopOwnedNativeProcess(
  child: ChildProcess,
  options?: NativeProcessOptions & {
    gracefulTimeoutMs?: number;
    forceTimeoutMs?: number;
  },
): Promise<void>;
