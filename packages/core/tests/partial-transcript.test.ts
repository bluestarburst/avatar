import { expect, it } from "vitest";
import { agreePartial } from "../src/conversation/partialTranscript.js";

it("keeps agreed words stable and the new or revised tail tentative", () => {
  expect(agreePartial(undefined, "  book a table  ")).toEqual({
    text: "book a table", stable: "", tentative: "book a table",
  });
  expect(agreePartial("book a table", "book a table for four")).toEqual({
    text: "book a table for four", stable: "book a table", tentative: "for four",
  });
  expect(agreePartial("book a table", "book a reservation")).toEqual({
    text: "book a reservation", stable: "book a", tentative: "reservation",
  });
  expect(agreePartial("book a table", "book a table")).toEqual({
    text: "book a table", stable: "book a table", tentative: "",
  });
  expect(agreePartial("book a table", "  ")).toEqual({ text: "", stable: "", tentative: "" });
});
