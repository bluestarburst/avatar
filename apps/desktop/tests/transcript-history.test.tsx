// @vitest-environment happy-dom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { useTranscriptHistory, type TranscriptHistoryLoader, type TranscriptHistoryPage } from "../src/components/TranscriptHistory.js";
afterEach(cleanup);
const message = (ordinal: number) => ({ id: String(ordinal), historyOrdinal: String(ordinal), role: "assistant" as const, text: `Evidence ${ordinal}` });
it("keeps three pages, preserves row indices and reloads evicted newer pages from storage", async () => {
  const load = vi.fn<TranscriptHistoryLoader>().mockImplementation(async before => {
    const end = before ? Number(before) - 1 : 200;
    return { messages:Array.from({length:50},(_,index)=>message(end-49+index)),hasMore:end>50 };
  });
  const { result } = renderHook(() => useTranscriptHistory(Array.from({length:50},(_,index)=>message(151+index)), true, load));
  for(let count=0;count<3;count++) await act(async () => { result.current.loadOlder(); });
  expect(load.mock.calls).toEqual([["151"],["101"],["51"]]);
  expect(result.current.messages).toHaveLength(150);
  expect(result.current.messages[0]?.id).toBe("1");
  expect(result.current.messages.at(-1)?.id).toBe("150");
  expect(result.current.firstItemIndex).toBe(999850);
  await act(async () => { result.current.loadNewer(); });
  expect(load.mock.calls.at(-1)).toEqual([undefined]);
  expect(result.current.messages).toHaveLength(150);
  expect(result.current.messages[0]?.id).toBe("51");
  expect(result.current.messages.at(-1)?.id).toBe("200");
  expect(result.current.firstItemIndex).toBe(999900);
});
it("coalesces scroll-edge requests and leaves the window intact on storage failure", async () => {
  let finish!: (page: TranscriptHistoryPage) => void;
  const load = vi.fn<TranscriptHistoryLoader>().mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
    .mockRejectedValueOnce(new Error("Unavailable"));
  const {result}=renderHook(()=>useTranscriptHistory([message(101)],true,load));
  act(()=>{result.current.loadOlder();result.current.loadOlder();});
  expect(load).toHaveBeenCalledOnce();
  expect(result.current.loading).toBe("older");
  await act(async()=>{finish({messages:[message(51)],hasMore:true});});
  await act(async()=>{result.current.loadOlder();});
  expect(result.current.error).toContain("History could not be loaded");
  expect(result.current.messages.map(message=>message.id)).toEqual(["51","101"]);
});

it.each(["older", "newer"] as const)("keeps the visible page when fast scrolling reverses a pending %s read", async direction => {
  const page = (before?: string): TranscriptHistoryPage => {
    const end = before ? Number(before) - 1 : 500;
    return { messages: Array.from({ length: 50 }, (_, index) => message(end - 49 + index)), hasMore: end > 50 };
  };
  const pending: Array<() => void> = [];
  let reads = 0;
  const load = vi.fn<TranscriptHistoryLoader>().mockImplementation(before => {
    if (++reads <= 3) return Promise.resolve(page(before));
    return new Promise(resolve => { pending.push(() => resolve(page(before))); });
  });
  const { result } = renderHook(() => useTranscriptHistory(Array.from({ length: 50 }, (_, index) => message(451 + index)), true, load));
  for (let count = 0; count < 3; count++) await act(async () => { result.current.loadOlder(); });
  act(() => { direction === "older" ? result.current.loadOlder() : result.current.loadNewer(); });
  act(() => { result.current.rangeChanged(direction === "older"
    ? { startIndex: 999980, endIndex: 999999 }
    : { startIndex: 999850, endIndex: 999870 }); });
  await act(async () => { pending.shift()!(); });
  // The reversed-to page stays mounted while the appropriate opposite read is pending.
  expect(result.current.messages[0]?.id).toBe("301");
  expect(result.current.messages.at(-1)?.id).toBe("450");
  expect(result.current.firstItemIndex).toBe(999850);
  await act(async () => { pending.shift()!(); });
  expect(result.current.messages).toHaveLength(150);
  expect(result.current.messages[0]?.id).toBe(direction === "older" ? "351" : "251");
  expect(result.current.messages.at(-1)?.id).toBe(direction === "older" ? "500" : "400");
});
