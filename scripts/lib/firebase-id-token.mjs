export function userIdFromFirebaseIdToken(idToken) {
  try {
    const segments = idToken.split(".");
    if (segments.length !== 3) return "";
    const claims = JSON.parse(Buffer.from(segments[1], "base64url").toString("utf8"));
    return typeof claims.user_id === "string"
      ? claims.user_id.trim()
      : typeof claims.sub === "string"
        ? claims.sub.trim()
        : "";
  } catch {
    return "";
  }
}
