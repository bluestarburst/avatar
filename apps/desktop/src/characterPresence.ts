import type { CharacterState } from "@assistant/core/browser";

export interface CharacterPlace { deviceId: string; character?: CharacterState }

/**
 * The one computer she is on. Every desktop works this out from the same saved
 * states, so no message says "move": where Hermes is using a computer first,
 * then where the person last used Avatar. A computer that cannot be reached, or
 * has her turned off, is left out; with none left there is no home.
 */
export function characterHome(places: readonly CharacterPlace[], reachable: (deviceId: string) => boolean): string | undefined {
  return places
    .flatMap(({ deviceId, character }) => character?.shown && reachable(deviceId) ? [{ deviceId, ...character }] : [])
    .sort((a, b) => Number(b.working) - Number(a.working) || b.activeAt - a.activeAt || (a.deviceId < b.deviceId ? -1 : 1))[0]?.deviceId;
}

/** Repeated use on one computer is saved again only this often. */
const REFRESH_ACTIVE_MS = 10 * 60_000;
/** Hermes ends computer use with its turn. A crash must not keep her here. */
const WORKING_LIMIT_MS = 5 * 60_000;

export interface CharacterPresence {
  state(): CharacterState | undefined;
  /** The person used Avatar on this computer: a message, a call, or asking for her here. */
  used(): void;
  /** Computer use started, continued or ended on this computer. */
  working(on: boolean): void;
  /** Something she depends on changed: a saved state, a connection or her switch. */
  refresh(): void;
  home(): string | undefined;
  subscribe(listener: () => void): () => void;
  dispose(): void;
}

export function createCharacterPresence(options: {
  deviceId: string;
  /** Whether this computer can show her and has her turned on. */
  shown(): Promise<boolean>;
  /** Saved states of every computer, or undefined while the history is closed. */
  places(): Promise<readonly CharacterPlace[] | undefined>;
  connected(deviceId: string): boolean;
  /** Save this computer's `state()`. */
  publish(): Promise<void>;
  setHere(here: boolean): Promise<unknown>;
  now?(): number;
}): CharacterPresence {
  const now = options.now ?? Date.now;
  const listeners = new Set<() => void>();
  let current: CharacterState | undefined;
  let pendingUse = false, working = false, disposed = false;
  let home: string | undefined, applied: boolean | undefined;
  let limit: ReturnType<typeof setTimeout> | undefined;
  let running: Promise<void> | undefined, again = false;

  async function settle() {
    const [shown, places] = await Promise.all([options.shown(), options.places()]);
    if (disposed) return;
    const others = (places ?? []).filter(place => place.deviceId !== options.deviceId);
    const own = places?.find(place => place.deviceId === options.deviceId)?.character;
    let activeAt = Math.max(current?.activeAt ?? 0, own?.activeAt ?? 0);
    if (pendingUse) {
      pendingUse = false;
      const latest = Math.max(0, ...others.map(place => place.character?.activeAt ?? 0));
      // Past every state seen, so a clock that runs behind still counts as the latest use.
      if (activeAt <= latest || now() - activeAt > REFRESH_ACTIVE_MS) activeAt = Math.max(now(), latest + 1);
    }
    current = { shown, activeAt, working };
    const next = characterHome([...others, { deviceId: options.deviceId, character: current }],
      deviceId => deviceId === options.deviceId || options.connected(deviceId));
    const here = next === undefined || next === options.deviceId;
    if (applied !== here) {
      await options.setHere(here);
      applied = here;
    }
    if (next !== home) {
      home = next;
      listeners.forEach(listener => listener());
    }
    if (places && (own?.shown !== shown || own.activeAt !== activeAt || own.working !== working)) await options.publish();
  }

  function refresh() {
    if (disposed) return;
    if (running) { again = true; return; }
    running = settle().catch(error => console.warn("[Assistant] Could not place the desktop character.", error)).finally(() => {
      running = undefined;
      if (again) { again = false; refresh(); }
    });
  }

  function setWorking(on: boolean) {
    clearTimeout(limit);
    if (on) limit = setTimeout(() => setWorking(false), WORKING_LIMIT_MS);
    if (working === on) return;
    working = on;
    refresh();
  }

  return {
    state: () => current,
    used() { pendingUse = true; refresh(); },
    working: setWorking,
    refresh,
    home: () => home,
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    dispose() { disposed = true; clearTimeout(limit); listeners.clear(); },
  };
}
