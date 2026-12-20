import assert from "node:assert/strict";
import test from "node:test";
import { userIdFromFirebaseIdToken } from "../lib/firebase-id-token.mjs";

function tokenWithClaims(claims) {
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${encode({ alg: "none" })}.${encode(claims)}.signature`;
}

test("extracts the Firebase user_id used by OpenRTC owned-device discovery", () => {
  assert.equal(
    userIdFromFirebaseIdToken(tokenWithClaims({ user_id: " scoped-user ", sub: "fallback" })),
    "scoped-user",
  );
});

test("falls back to subject and rejects malformed tokens", () => {
  assert.equal(userIdFromFirebaseIdToken(tokenWithClaims({ sub: "subject-user" })), "subject-user");
  assert.equal(userIdFromFirebaseIdToken("not-a-jwt"), "");
  assert.equal(userIdFromFirebaseIdToken("a.!!.c"), "");
});
