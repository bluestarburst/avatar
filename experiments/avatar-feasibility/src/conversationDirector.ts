type Cue = { face: "delight" | "concern" | "curious" | "warm" | "cross"; motion: string; also?: string; air?: string; trip?: "come-close" | "scold" | "burst" };
type Message = { messageId: string; text: string; role: string };

// `also` is for when it did `motion` the last time.
// `air` is the same feeling off the ground, for when it is free and lively enough;
// `trip` is it said right up at the glass, when she has not just done that.
export function reaction(text: string): Cue | undefined {
  const line = text.slice(0, 384).split("```")[0].trim();
  if (/\b(sorry|sad|worried|scared|upset|struggling|frustrated|disappointed|unfortunately|failed|not working|didn't work)\b|😢|😞/iu.test(line))
    return { face: "concern", motion: "nod" };
  if (/\b(baka|dummy|idiot|liar|shut up|how dare you|you're (wrong|mean|lying|annoying)|(am|are|is|did|do|does) (not|too)!|no way!|fight me|prove it|take that back|(that's|so) (unfair|not fair|rude))|\b(hey|excuse me)!{2,}|😠|😡|💢/iu.test(line))
    return { face: "cross", motion: "scold", trip: "scold" };
  if (/\b(haha\w*|hehe\w*|lol|lmao|hilarious|so funny|joke)\b|😂|🤣/iu.test(line))
    return { face: "delight", motion: "clap", air: "cloud-laugh" };
  if (/\b(come (here|closer|over)|look at (me|this)|i'm bored|so bored|are you there|over here)\b/iu.test(line))
    return { face: "warm", motion: "wave", air: "swim", trip: "come-close" };
  if (/^(hi|hey|hello|good morning|good evening)\b|👋/iu.test(line))
    return { face: "warm", motion: "wave", air: "swoop" };
  if (/\b(it worked|we did it|congratulations|amazing|woo+|yay)\b|🎉/iu.test(line))
    return { face: "delight", motion: "clap", air: "cheer", trip: "burst" };
  if (/\b(thanks|thank you|awesome|wonderful|great job)\b|❤️|😊/iu.test(line))
    return { face: "delight", motion: "clap", also: "nod" };
  if (/\b(idk|no idea|no clue|(don't|do not) know|not sure|whatever)\b/iu.test(line))
    return { face: "curious", motion: "shrug" };
  if (/\b(weird|strange|confusing|makes no sense|upside down|hmm+)\b/iu.test(line))
    return { face: "curious", motion: "think", air: "peer" };
  if (/\?\s*$|^(how|why|what|could you|can you)\b/iu.test(line))
    return { face: "curious", motion: "think" };
}

// Only inspect the active tail. Never retain transcript text or replay history on load.
export function conversationDirector() {
  let conversation: string | undefined;
  let last = "", reacted = "", length = 0, next = 0;
  let history: Array<{ at: number; cue: Cue }> = [];
  let queue: typeof history = [];
  return {
    observe(id: string | undefined, message: Message | undefined, now: number) {
      if (id !== conversation || !message) {
        conversation = id;
        last = reacted = message?.messageId ?? "";
        history = []; queue = []; next = 0;
        return;
      }
      if (message.role !== "user" && message.role !== "assistant") return;
      if (last !== message.messageId) {
        last = message.messageId; length = 0; queue = [];
      }
      if (last === reacted || now < next || !message.text || length >= 384) return;
      if (length && message.text.length < length + 16 && !/[?!.]$/.test(message.text)) return;
      length = message.text.length;
      const cue = reaction(message.text);
      if (!cue) return;
      reacted = last;
      next = now + 2;
      history.push({ at: now, cue });
      if (history.length > 12) history.shift();
      return cue;
    },
    replay(now: number) {
      let at = now;
      queue = history.map(({ cue, at: original }, i) => {
        if (i) at += Math.min(4, Math.max(2, original - history[i-1].at));
        return { at, cue };
      });
      return queue.length;
    },
    take(now: number) {
      if (queue.length && queue[0].at <= now) return queue.shift()?.cue;
    },
    stop() { queue = []; },
  };
}
