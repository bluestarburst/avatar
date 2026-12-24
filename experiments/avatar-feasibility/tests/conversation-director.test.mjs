import { test } from "node:test";
import assert from "node:assert/strict";
import { conversationDirector, reaction } from "../src/conversationDirector.ts";
import { createSpeechTrack } from "../src/liveliness.mjs";

test("live messages only, including incremental text and conversation switches", () => {
  const d = conversationDirector();
  const send = (messageId, text, time) => d.observe("a", { messageId, text, role: "assistant" }, time);
  assert.equal(send("old", "Thanks", 0), undefined);
  assert.equal(send("new", "I", 1), undefined);
  assert.equal(send("new", "I am sorry!", 1.1).face, "concern");
  assert.equal(send("new", "I am sorry! Thanks.", 4), undefined);
  assert.equal(send("next", "What happened?", 5).face, "curious");
  assert.equal(d.replay(9), 2);
  assert.equal(d.take(9).face, "concern");
  assert.equal(d.take(10), undefined);
  assert.equal(d.take(13).face, "curious");
  d.observe("b", undefined, 14);
  assert.equal(d.replay(14), 0);
  assert.equal(d.observe("b", {messageId:"first", role:"user", text:"hello"}, 15).motion, "wave");
});
test("a feeling worth leaving the ground for names its move, and an apology never does", () => {
  assert.equal(reaction("haha that joke was so funny").air, "cloud-laugh");
  assert.equal(reaction("It worked! Amazing").air, "cheer");
  assert.equal(reaction("hey there").air, "swoop");
  assert.equal(reaction("come closer").air, "swim");
  assert.equal(reaction("hmm, that is weird").air, "peer");
  for (const text of ["sorry, it failed haha", "thanks!", "What time is it?"]) assert.equal(reaction(text).air, undefined);
});
test("an argument, a triumph and a call bring her up to the glass; small talk does not", () => {
  assert.deepEqual([reaction("You're wrong, baka!").trip, reaction("You're wrong, baka!").face], ["scold", "cross"]);
  assert.equal(reaction("We did it!").trip, "burst");
  assert.equal(reaction("come here").trip, "come-close");
  for (const text of ["hello", "thanks!", "What time is it?", "sorry, no way! it failed", "Is that right?"]) assert.equal(reaction(text).trip, undefined, text);
});
test("bounded replay, interrupted by a fresh turn", () => {
  const d = conversationDirector();
  for (let i=0;i<30;i++) d.observe("a",{messageId:String(i),role:"user",text:"thanks"},i*3);
  assert.equal(d.replay(90),12);
  d.observe("a",{messageId:"new",role:"user",text:"continue"},91);
  assert.equal(d.take(100),undefined);
  assert.equal(reaction("thanks but it failed").face,"concern");
  assert.equal(reaction("x".repeat(100000)+" thanks"),undefined);
});
test("speech interpolates 30 Hz envelope and cuts off immediately", () => {
  const track=createSpeechTrack();
  track.cue({envelope:[0,1,0],rate:30},0);
  assert.equal(track.level(1/60),.5);
  track.cue({stop:true},.02);
  assert.equal(track.speaking(.02),false);
  assert.equal(track.level(.03),0);
});
