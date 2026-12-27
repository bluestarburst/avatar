"""Who has the floor while a reply plays: keep the caller's words, then decide.

Pure turn-taking. Hermes still owns recording, endpointing, transcription and
stop phrases; the client still owns capture, echo cancellation and playback.
Every duration is counted in 16 kHz samples, never read from a clock, so the
same audio always gives the same decisions (scripts/voice-duplex-replay.py).

While a reply plays, Hermes hears silence and the caller's audio is held here.
The reply is first lowered, then paused, and only stopped once the held words
turn out to be an interruption. "mm hmm" or our own echo lets it carry on.
"""
import difflib
import re
from collections import deque

RATE = 16000
PREROLL = int(1.2 * RATE)      # Hermes' own listener keeps the same lead-in.
DUCK = int(0.3 * RATE)         # Speech this long lowers the reply.
PAUSE = int(0.6 * RATE)        # Speech this long pauses it.
JUDGE = int(0.9 * RATE)        # Speech still going: read the words now...
AGAIN = int(0.6 * RATE)        # ...and again this often until they decide.
GAP = int(0.3 * RATE)          # Silence that ends an attempt.
HOLD = 30 * RATE               # Most audio held for one attempt.
CLOSE = 0.2                    # Quieter than this share of the caller: someone else, or echo.
LINGER = int(0.4 * RATE)       # The gap between two spoken clauses is still one reply.

PLAY, DUCKED, PAUSED, STOP = 'play', 'duck', 'pause', 'stop'

# Things people say while listening. They keep the reply going unless it had
# just asked something, when "yeah" is an answer.
BACKCHANNEL = frozenset((
    'mm', 'mmm', 'mhm', 'mmhmm', 'hm', 'hmm', 'uhhuh', 'uh', 'um', 'ah', 'aha', 'oh', 'ooh', 'huh',
    'yeah', 'yes', 'yep', 'yup', 'ok', 'okay', 'right', 'sure', 'cool', 'nice', 'great', 'good',
    'wow', 'i', 'see', 'got', 'it', 'interesting', 'true', 'exactly', 'totally', 'haha', 'ha',
    'gotcha', 'alright', 'perfect', 'thanks'))
# Allowed only with a listening word beside them: "I see", "got it", not "it".
_FILLER = frozenset(('i', 'it', 'got', 'see'))
_PHRASES = frozenset(('i see', 'got it'))


def words(text):
    return re.sub(r"[^\w\s]", '', (text or '').lower().replace('-', '')).split()


def is_backchannel(text):
    said = words(text)
    if not said or len(said) > 4 or any(word not in BACKCHANNEL for word in said):
        return False
    return ' '.join(said) in _PHRASES or any(word not in _FILLER for word in said)


def is_echo(text, spoken):
    """Whether the words heard are a stretch of what we were just saying."""
    heard, ours = words(text), words(spoken)
    if len(heard) < 2 or not ours:
        return False
    # A cut-off first or last word is common, so compare letters, not words.
    heard, ours = ' '.join(heard), ' '.join(ours)
    size = len(heard)
    starts = [0, *(at + 1 for at, letter in enumerate(ours) if letter == ' ')]
    return any(difflib.SequenceMatcher(None, heard, ours[at:at + size], False).ratio() >= 0.8 for at in starts)


def judge(text, spoken, attempt):
    """STOP when the caller wants the floor, PLAY when they were only listening.

    `text` is None when transcription failed: long speech then still wins.
    """
    if text is None:
        return STOP if attempt >= JUDGE else PLAY
    if not words(text):
        return PLAY
    recent = [line for line in spoken if line.strip()]
    if is_echo(text, ' '.join(recent)):
        return PLAY
    if is_backchannel(text):
        asked = any(line.rstrip(' "\'*_)').endswith('?') for line in recent[-2:])
        return STOP if asked else PLAY
    return STOP


class Floor:
    """Feed every microphone block; get back the audio Hermes should hear now.

    speech(block) -> bool      Silero for this block.
    transcribe(samples)        text, or None when it failed.
    spoken() -> [str]          the clauses most recently spoken aloud.
    run(work, done)            runs work() and hands its result to done(); live
                               calls use a worker thread, the replay runs inline.
    """

    def __init__(self, np, speech, transcribe, spoken, run):
        self.np, self.speech, self.transcribe = np, speech, transcribe
        self.spoken, self.run = spoken, run
        self.floor = PLAY
        self.playing = False
        self.generation = 0
        self.idle = LINGER          # Samples since the reply last played.
        self.level = 0.0            # Loudness of this block, and usually of the caller.
        self.caller = 0.0
        self.leaky = False          # Our own voice reaches this microphone.
        self.reset()

    def reset(self):
        """Forget held audio: mute, hang-up or a new call."""
        self.ring = deque()
        self.ringed = 0
        self.yielded = False        # The caller won; Hermes hears them directly.
        self.quiet = GAP
        self.run_length = 0         # Samples of the current run of speech.
        self.floor = PLAY
        self._clear()

    def _clear(self):
        self.held = None            # Audio of this attempt, lead-in included.
        self.attempt = 0            # Samples since the attempt began.
        self.next_judge = JUDGE
        self.asking = False
        self.verdict = None
        self.generation += 1

    def set_playing(self, playing):
        if playing == self.playing:
            return
        self.playing = playing
        if not playing:
            self.idle = LINGER if self.yielded else 0
            self.yielded = False
            if self.held is None:
                self.floor = PLAY
        elif self.held is None and self.quiet < GAP and self.run_length >= DUCK:
            # The reply arrived while the caller was already mid-sentence.
            self.yielded, self.floor = True, STOP

    @property
    def talking(self):
        return self.quiet < GAP

    @property
    def over(self):
        return not self.playing and self.idle >= LINGER

    def feed(self, block):
        """(blocks for Hermes, adopted). `adopted` marks held speech being handed over."""
        size = len(block)
        speaking = bool(self.speech(block))
        self.level = float(self.np.sqrt((block.astype('f4') ** 2).mean()))
        if self.over or self.yielded:
            if speaking:
                # Follows the loud parts of speech, and a softer caller within seconds.
                self.caller += (self.level - self.caller) * (0.5 if self.level > self.caller else 0.03)
        elif self.held is None and self.level < CLOSE * self.caller:
            speaking = False        # A voice across the room must not cut the reply.
        if speaking:
            self.run_length = self.run_length + size if self.quiet < GAP else size
            self.quiet = 0
        else:
            self.quiet += size
        if not self.playing:
            self.idle += size
        guarded = self.held is not None or not (self.over or self.yielded)
        if not guarded:
            self._keep(block)
            return [block], False
        silence = self.np.zeros_like(block)
        if self.held is None:
            self._keep(block)
            if speaking:
                self.held = list(self.ring)
                self.attempt = size
            return [silence], False
        self.held.append(block)
        self.attempt += size
        if self.attempt > HOLD:
            return self._hand_over()
        if speaking and not self.leaky and self.playing:
            if self.run_length >= PAUSE:
                self.floor = PAUSED
            elif self.run_length >= DUCK and self.floor == PLAY:
                self.floor = DUCKED
        if self.verdict is not None:
            return self._settle(silence)
        ended = self.quiet >= GAP
        if not self.asking and ended and self.attempt - self.quiet < DUCK:
            self._carry_on(True)    # A click or a cough: too short to read.
        elif not self.asking and (ended or self.attempt >= self.next_judge):
            self._ask()
            if self.verdict is not None:   # Inline runner: decided already.
                return self._settle(silence)
        return [silence], False

    def _ask(self):
        self.asking = True
        self.next_judge = self.attempt + AGAIN
        generation, attempt = self.generation, self.attempt
        audio = self.np.concatenate(self.held)
        self.verdict = None

        def done(text):
            if generation == self.generation:
                self.verdict = (judge(text, self.spoken(), attempt), bool(words(text)), text, attempt)
        self.run(lambda: self.transcribe(audio), done)

    def _settle(self, silence):
        (choice, worded, text, read), self.verdict, self.asking = self.verdict, None, False
        if choice == PLAY and self.over and worded and not is_echo(text or '', ' '.join(self.spoken())):
            choice = STOP           # Nothing left to talk over: "okay" is a turn now.
        if choice == STOP:
            return self._hand_over()
        if self.quiet >= GAP:
            if self.attempt - self.quiet <= read:   # No speech after what was read.
                self._carry_on(not worded)
        elif worded and is_echo(text or '', ' '.join(self.spoken())):
            # Our own voice is reaching the microphone. Stop reacting to level
            # until the caller next takes the floor; only different words interrupt.
            self.leaky = True
            self._carry_on(True)
        return [silence], False

    def _carry_on(self, keep):
        """Let the reply continue. `keep` holds on to the last words as a new lead-in."""
        self.floor = PLAY
        self.ring = deque(self.held[-self._tail():] if keep else ())
        self.ringed = sum(len(block) for block in self.ring)
        self._clear()

    def _tail(self):
        """Blocks of held audio that still fit the lead-in."""
        total = count = 0
        for block in reversed(self.held):
            total += len(block)
            if total > PREROLL:
                break
            count += 1
        return max(1, count)

    def _hand_over(self):
        held = self.held
        self.leaky = False
        self.yielded = self.playing
        self.floor = STOP if self.playing else PLAY
        self.ring, self.ringed = deque(), 0
        self._clear()
        return held, True

    def _keep(self, block):
        self.ring.append(block)
        self.ringed += len(block)
        while self.ringed - len(self.ring[0]) >= PREROLL:
            self.ringed -= len(self.ring.popleft())
