export interface PersonalityStyle {
  gestureFrequency: number;
  movementEnergy: number;
  expressiveness: number;
  mood?: { name: string; intensity: number; setAtMs: number; minutes: number } | null;
}
export let personality: PersonalityStyle = { gestureFrequency: .5, movementEnergy: .5, expressiveness: .5 };
export function setPersonality(style: PersonalityStyle) { personality = style; }
const faces: Record<string,string> = {
  cheerful:"happy", excited:"happy", proud:"happy", playful:"happy",
  concerned:"sad", curious:"surprised", calm:"relaxed", sleepy:"relaxed",
};
export function moodWeight(expression: string, now: number) {
  const { mood, expressiveness } = personality;
  if (!mood || faces[mood.name] !== expression || mood.minutes <= 0) return 0;
  const remaining = 1.5 * (1 - (now - mood.setAtMs) / (60000 * mood.minutes));
  return .45 * expressiveness * mood.intensity * Math.min(1, Math.max(0, remaining));
}
