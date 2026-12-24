import { test } from "vitest";
import assert from "node:assert/strict";
import { chatFrames } from "../src/avatar/chatFrames.ts";

test("chat stages the model, rejects blank frames, releases on blur and recovers from a lost window", async () => {
  const dataset = {};
  const frames = [];
  const image = {data: new Uint8ClampedArray([0,0,0,255]),width:1,height:1};
  const empty = {...image,data:new Uint8ClampedArray(4)};
  const reads = [empty, image, image, image];
  globalThis.window = globalThis;
  globalThis.document = { documentElement: { dataset }, createElement: () => ({
    getContext: () => ({ clearRect() {}, drawImage() {}, getImageData: () => reads.shift() ?? image }),
  }) };
  globalThis.BroadcastChannel = class {
    constructor() { frames.push(this); }
    postMessage(data) { this.last = data; }
    close() {}
  };
  const bridge = chatFrames();
  const stages = [];
  const render = (...size) => { stages.push(size); return true; };
  const canvas = { width: 1920, height: 1032 };
  const send = data => frames[0].onmessage({ data });
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

  bridge.draw(canvas, render);
  assert.equal(stages.length, 0, "no session, no stage render");
  assert.equal(dataset.avatarStage, undefined);

  send({ session: "one" });
  assert.equal(dataset.avatarStage, "true", "a chat session stages the model before its first frame");
  bridge.draw(canvas, render);
  assert.equal(frames[0].last, undefined, "a transparent frame is never sent");
  await wait(60);
  bridge.draw(canvas, render);
  assert.equal(frames[0].last.frame, image);
  assert.deepEqual(stages.at(-1), [630, 945], "a 2:3 portrait at chat resolution");

  frames[0].last = undefined;
  await wait(60);
  bridge.draw(canvas, render);
  assert.equal(frames[0].last, undefined, "slow receivers cannot accumulate frames");
  send({ session: "one", ack: true });
  bridge.draw({ width: 400, height: 300 }, render);
  assert.equal(frames[0].last.frame, image);
  assert.deepEqual(stages.at(-1), [200, 300], "never larger than the drawing buffer");

  send({ session: "one", ack: true, width: 640, height: 1600 });
  send({ session: "one", width: 640, height: 1600 });
  await wait(60);
  bridge.draw({ width: 2680, height: 2200 }, render);
  assert.deepEqual(stages.at(-1), [576, 1440], "a tall chat panel gets a frame of its own shape");
  send({ session: "one", ack: true });
  send({ session: "one", width: 300, height: 360 });
  await wait(60);
  bridge.draw(canvas, render);
  assert.deepEqual(stages.at(-1), [300, 360], "a small panel is never sent more pixels than it shows");

  send({ session: "one", release: true });
  assert.equal(dataset.avatarStage, undefined, "blur returns the model to the desktop");

  send({ session: "two" });
  send({ session: "one", release: true });
  assert.equal(dataset.avatarStage, "true", "a stale release cannot unstage a newer session");
  await wait(1500);
  assert.equal(dataset.avatarStage, undefined, "a lost chat window never strands the model");
  bridge.dispose();
});
