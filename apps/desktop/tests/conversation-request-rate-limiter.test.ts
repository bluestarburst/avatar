import { describe, expect, it } from "vitest";
import type { ConversationWorkspacePayload } from "@assistant/core/conversation";
import {
  ConversationRequestRateLimitError,
  ConversationRequestRateLimiter,
  conversationRequestClass,
} from "../src/conversationRequestRateLimiter.js";

describe("conversation request rate limiter", () => {
  it("bounds bursts, reports a retry window, and refills from an injected clock", () => {
    let nowMs = 10_000;
    const limiter = new ConversationRequestRateLimiter({
      nowMs: () => nowMs,
      policies: {
        mutation: { capacity: 2, refillTokensPerSecond: 1 },
      },
    });
    const request = payload("decide_approval");

    limiter.consume("mobile-a", request);
    limiter.consume("mobile-a", request);
    expect(() => limiter.consume("mobile-a", request)).toThrow(
      ConversationRequestRateLimitError,
    );
    try {
      limiter.consume("mobile-a", request);
    } catch (error) {
      expect(error).toMatchObject({
        code: "rate_limited",
        requestClass: "mutation",
        retryAfterMs: 1_000,
      });
    }

    nowMs += 1_000;
    expect(() => limiter.consume("mobile-a", request)).not.toThrow();
  });

  it("isolates admitted devices and expensive action classes", () => {
    const limiter = new ConversationRequestRateLimiter({
      nowMs: () => 20_000,
      policies: {
        image: { capacity: 1, refillTokensPerSecond: 0.1 },
        subscription: { capacity: 1, refillTokensPerSecond: 0.1 },
      },
    });

    limiter.consume("mobile-a", payload("request_tool_result_image"));
    expect(() => limiter.consume("mobile-a", payload("request_tool_result_image")))
      .toThrow(ConversationRequestRateLimitError);
    expect(() => limiter.consume("mobile-b", payload("request_tool_result_image")))
      .not.toThrow();
    expect(() => limiter.consume("mobile-a", payload("subscribe_conversation")))
      .not.toThrow();
    expect(() => limiter.consume("mobile-a", payload("subscribe_conversation")))
      .toThrow(ConversationRequestRateLimitError);
  });

  it("classifies mutations, images, subscriptions and other requests independently", () => {
    expect(conversationRequestClass(payload("decide_approval"))).toBe("mutation");
    expect(conversationRequestClass(payload("request_tool_result_image"))).toBe("image");
    expect(conversationRequestClass(payload("subscribe_conversation"))).toBe("subscription");
    expect(conversationRequestClass(payload("request_memory"))).toBe("synchronization");
  });

  it("rejects invalid identities and policy configuration", () => {
    const limiter = new ConversationRequestRateLimiter();
    expect(() => limiter.consume("", payload("request_memory"))).toThrow(
      "device identity is invalid",
    );
    expect(() => new ConversationRequestRateLimiter({
      policies: {
        subscription: { capacity: 0, refillTokensPerSecond: 1 },
      },
    })).toThrow("rate policy is invalid");
  });
});

function payload(kind: ConversationWorkspacePayload["kind"]): ConversationWorkspacePayload {
  return { kind } as ConversationWorkspacePayload;
}
