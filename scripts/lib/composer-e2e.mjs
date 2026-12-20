// The chat composer in the real webview: one pill when idle, a card once the text wraps, capped and scrolling when it
// is long. Everything is measured from layout and driven with real input, IME composition and key events.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const LONG = "Please compare the three options we talked about yesterday and tell me which one is the least risky to ship "
  + "this week, including what we would have to verify before turning it on for everyone, and who should look at it "
  + "first so that nothing is missed when the change reaches the other devices later today.";
const COMPOSED = " これは長い日本語の入力です。変換中でも入力欄は同じままです。";

export async function checkComposer(page, shots) {
  mkdirSync(shots, { recursive: true });
  const shot = async (name) => writeFileSync(join(shots, `${name}.png`), await page.screenshot());
  const layout = () => page.evaluate(() => {
    const field = document.querySelector(".composer-field");
    const input = field.querySelector("textarea");
    const box = (element) => element.getBoundingClientRect();
    return {
      expanded: field.dataset.expanded === "true", height: box(field).height, width: box(field).width,
      inputHeight: box(input).height, inputWidth: box(input).width, inputBottom: box(input).bottom,
      actionsTop: box(field.querySelector(".composer-actions")).top,
      attachTop: box(field.querySelector('[aria-label="Add attachment"]')).top,
      scrolls: input.scrollHeight > input.clientHeight + 1, overflowY: getComputedStyle(input).overflowY,
      sideScroll: input.scrollWidth > input.clientWidth + 1, viewport: innerHeight,
      focused: document.activeElement === input, value: input.value, placeholder: input.placeholder,
      controls: [...field.querySelectorAll("button")].map((button) => button.getAttribute("aria-label")),
    };
  });
  const settle = () => page.waitFor("the composer to finish resizing", () =>
    document.querySelector(".composer-field").getAnimations().length === 0);
  const enter = async (modifiers = 0) => {
    for (const type of ["keyDown", "keyUp"]) {
      await page.send("Input.dispatchKeyEvent", {
        type, modifiers, key: "Enter", code: "Enter", windowsVirtualKeyCode: 13,
        ...(type === "keyDown" ? { text: "\r" } : {}),
      });
    }
  };
  const selector = 'textarea[aria-label="Message to Avatar"]';

  await settle();
  const idle = await layout();
  assert.equal(idle.expanded, false, "The idle composer is a pill.");
  assert.ok(idle.height <= 52, `The idle pill is one control tall, not ${idle.height}px.`);
  assert.match(idle.placeholder, /^Message \S/);
  assert.deepEqual(idle.controls, ["Add attachment", "Record voice locally", "Call Teto"]);
  await shot("idle");

  await page.type(selector, LONG);
  await page.waitFor("the wrapped composer", () => document.querySelector(".composer-field").dataset.expanded === "true");
  await settle();
  const wrapped = await layout();
  assert.ok(wrapped.inputHeight > idle.inputHeight * 1.5, "Wrapped text must grow the prompt.");
  assert.ok(wrapped.height > idle.height + 30, "Wrapped text must grow the composer into a card.");
  assert.ok(wrapped.inputWidth > wrapped.width - 24, "The wrapped text takes the full width.");
  assert.ok(wrapped.actionsTop >= wrapped.inputBottom && wrapped.attachTop >= wrapped.inputBottom, "Controls sit under the text.");
  assert.equal(wrapped.sideScroll, false, "Text wraps softly instead of scrolling sideways.");
  assert.deepEqual(wrapped.controls, ["Add attachment", "Record voice locally", "Send message"]);
  await shot("wrapped");

  await enter(8);
  await page.send("Input.insertText", { text: "A second paragraph." });
  assert.equal((await layout()).value, `${LONG}\nA second paragraph.`, "Shift+Enter adds a line and sends nothing.");

  await page.send("Input.imeSetComposition", { text: COMPOSED, selectionStart: COMPOSED.length, selectionEnd: COMPOSED.length });
  await settle();
  assert.equal((await layout()).focused, true, "Growing must not take focus from an open composition.");
  await page.send("Input.insertText", { text: COMPOSED });
  assert.equal((await layout()).value, `${LONG}\nA second paragraph.${COMPOSED}`, "The composition commits exactly once.");

  await page.type(selector, Array.from({ length: 40 }, (_, index) => `Line ${index + 1}`).join("\n"));
  await settle();
  const full = await layout();
  assert.ok(Math.abs(full.inputHeight - full.viewport * 0.4) <= 2, `The prompt stops at 40% of the viewport, not ${full.inputHeight}px.`);
  assert.ok(full.scrolls && full.overflowY === "auto", "Past the maximum the text scrolls inside.");
  await shot("maximum");

  await page.type(selector, "");
  await page.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8 });
  await page.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8 });
  await page.waitFor("the pill after clearing", () => document.querySelector(".composer-field").dataset.expanded === "false"
    && document.querySelector(".composer-field textarea").value === "");

  await page.type(selector, LONG, { submit: true });
  await page.waitFor("the sent long message back to an empty pill", () => {
    const field = document.querySelector(".composer-field");
    return field.dataset.expanded === "false" && field.querySelector("textarea").value === "";
  });
  await page.waitFor("the long message in the transcript", (text) =>
    [...document.querySelectorAll('article[aria-label="user message"]')].some((article) => article.innerText.includes(text)), [LONG.slice(0, 80)]);
  await settle();
  await shot("sent");
  return shots;
}
