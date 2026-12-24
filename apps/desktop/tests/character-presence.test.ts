import { afterEach, expect, it, vi } from "vitest";
import type { CharacterState } from "@assistant/core/browser";
import { characterHome, createCharacterPresence, type CharacterPlace } from "../src/characterPresence.js";

afterEach(() => vi.useRealTimers());

const at = (deviceId: string, activeAt: number, more: Partial<CharacterState> = {}): CharacterPlace =>
  ({ deviceId, character: { shown: true, activeAt, working: false, ...more } });

it("goes where the work is, then where the person last was, among computers that can show her", () => {
  const all = () => true;
  expect(characterHome([at("mac", 20), at("pc", 10)], all)).toBe("mac");
  expect(characterHome([at("mac", 20), at("pc", 10, { working: true })], all)).toBe("pc");
  expect(characterHome([at("mac", 20), at("pc", 10)], id => id !== "mac")).toBe("pc");
  expect(characterHome([at("mac", 20, { shown: false }), at("pc", 10), { deviceId: "phone" }], all)).toBe("pc");
  expect(characterHome([at("pc", 5), at("mac", 5)], all)).toBe(characterHome([at("mac", 5), at("pc", 5)], all));
  expect(characterHome([at("mac", 20, { shown: false })], all)).toBeUndefined();
});

/** Two desktops sharing one saved record, as replication gives them. */
function desktops() {
  const saved = new Map<string, CharacterState>();
  const visible: Record<string, boolean> = {}, writes: string[] = [];
  const link = { up: true }, clock = { pc: 1_000_000, mac: 1_000_000 };
  const all: Record<string, ReturnType<typeof createCharacterPresence>> = {};
  const add = (deviceId: "pc" | "mac") => {
    const presence = createCharacterPresence({
      deviceId, shown: async () => true, connected: () => link.up, now: () => clock[deviceId],
      places: async () => [...saved].map(([id, character]) => ({ deviceId: id, character })),
      publish: async () => {
        saved.set(deviceId, presence.state()!);
        writes.push(deviceId);
        Object.values(all).forEach(other => other.refresh());
      },
      setHere: async here => { visible[deviceId] = here; },
    });
    all[deviceId] = presence;
    presence.refresh();
    return presence;
  };
  return { pc: add("pc"), mac: add("mac"), visible, link, clock, writes, saved, all };
}
const settled = () => vi.advanceTimersByTimeAsync(5);

it("shows her on exactly one computer as messages and computer use move between them", async () => {
  vi.useFakeTimers();
  const { pc, mac, visible, writes, clock } = desktops();
  await settled();
  expect(Object.values(visible).filter(Boolean)).toHaveLength(1);

  pc.used(); await settled();
  expect(visible).toEqual({ pc: true, mac: false });
  // The Mac's clock runs a minute behind; its message is still the latest use.
  clock.mac -= 60_000;
  mac.used(); await settled();
  expect(visible).toEqual({ pc: false, mac: true });
  expect([pc.home(), mac.home()]).toEqual(["mac", "mac"]);

  pc.working(true); await settled();
  expect(visible).toEqual({ pc: true, mac: false });
  const before = writes.length;
  pc.working(true); mac.used(); await settled();
  expect(visible.pc).toBe(true);
  expect(writes).toHaveLength(before);
  pc.working(false); await settled();
  expect(visible).toEqual({ pc: false, mac: true });
});

it("comes back when the other computer goes away, and when computer use never reports its end", async () => {
  vi.useFakeTimers();
  const { pc, mac, visible, link } = desktops();
  mac.used(); await settled();
  expect(visible.pc).toBe(false);
  link.up = false; pc.refresh(); await settled();
  expect(visible.pc).toBe(true);
  link.up = true; pc.refresh(); await settled();
  expect(visible.pc).toBe(false);
  pc.working(true); await settled();
  expect(visible.pc).toBe(true);
  await vi.advanceTimersByTimeAsync(5 * 60_000 + 10);
  expect(visible).toEqual({ pc: false, mac: true });
});
