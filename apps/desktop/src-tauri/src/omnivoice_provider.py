"""Local speech command provider. No agent/session/voice-loop ownership.

Hermes invokes `generate --input ... --output ...`. A private Unix socket keeps
the model and reference prompt warm; idle engines release weights after an hour.
Windows has no AF_UNIX in CPython, so it uses a loopback port gated by a random
token written to the user-private voice directory.
Only model acquisition uses the network. Inference uses installed local files.
"""
import argparse
import contextlib
import hashlib
import hmac
import json
import os
import secrets
from pathlib import Path
import select
import socket
import struct
import subprocess
import sys
import threading
import time
import tempfile


MODEL_REVISION = "c5fdb5ccb189668d56333f77ba2629f4cd7535f4"
# Bump when reference preprocessing or the embedding layout changes; old
# embeddings then miss the cache and are recomputed from the installed WAV.
PREPROCESS_VERSION = 1
POCKET_LANGUAGES = frozenset({"english"})
# Streamed replies are frames: one kind byte, a big-endian length, then the body.
# H = JSON header, P = int16 little-endian PCM, E = JSON end, X = UTF-8 error.
FRAME = struct.Struct(">cI")
MAX_FRAME_BYTES = 16 * 1024 * 1024
ROOT = Path(__file__).resolve().parent
WINDOWS = os.name == "nt"
if WINDOWS:
    # %LOCALAPPDATA% app data is already private to this Windows user.
    ENDPOINT = ROOT / "voice-endpoint.json"
else:
    SOCKET_DIR = Path(tempfile.gettempdir()) / ("assistant-voice-" + str(os.getuid()) + "-" + hashlib.sha256(str(ROOT).encode()).hexdigest()[:12])
    SOCKET = SOCKET_DIR / "voice.sock"


def lock_exclusive(stream, blocking=True):
    """Process-lifetime advisory lock; the OS releases it when the owner exits."""
    if WINDOWS:
        import msvcrt
        stream.seek(0)
        while True:
            try:
                msvcrt.locking(stream.fileno(), msvcrt.LK_NBLCK, 1)
                return
            except OSError:
                if not blocking:
                    raise BlockingIOError("lock is held")
                time.sleep(.1)
    import fcntl
    fcntl.flock(stream, fcntl.LOCK_EX if blocking else fcntl.LOCK_EX | fcntl.LOCK_NB)


def connect():
    if WINDOWS:
        endpoint = json.loads(ENDPOINT.read_text())
        client = socket.create_connection(("127.0.0.1", int(endpoint["port"])), timeout=600)
        client.sendall(endpoint["token"].encode() + b"\n")
        return client
    client = socket.socket(socket.AF_UNIX)
    client.settimeout(600)
    client.connect(str(SOCKET))
    return client


def clear_endpoint():
    if WINDOWS:
        ENDPOINT.unlink(missing_ok=True)
    else:
        SOCKET.unlink(missing_ok=True)


def spawn_server(log, python=None):
    if WINDOWS:
        # Survive the per-request client and Hermes' cmd.exe without a console window.
        flags = subprocess.CREATE_NEW_PROCESS_GROUP | subprocess.CREATE_NO_WINDOW
        subprocess.Popen([python or sys.executable, "-I", __file__, "serve"], stdin=subprocess.DEVNULL,
                         stdout=log, stderr=log, creationflags=flags, close_fds=True)
    else:
        subprocess.Popen([python or sys.executable, "-I", __file__, "serve"], stdin=subprocess.DEVNULL,
                         stdout=log, stderr=log, start_new_session=True)


def connected_client(python=None):
    """Connect to the running speech helper, starting it with `python` (the speech runtime) if needed."""
    ROOT.mkdir(parents=True, exist_ok=True, mode=0o700)
    if not WINDOWS:
        if SOCKET_DIR.is_symlink():
            raise RuntimeError("Invalid local speech socket directory.")
        SOCKET_DIR.mkdir(mode=0o700, exist_ok=True)
        if SOCKET_DIR.stat().st_uid != os.getuid():
            raise RuntimeError("Local speech socket has another owner.")
        os.chmod(SOCKET_DIR, 0o700)
    with (ROOT / "startup.lock").open("a+") as lock:
        lock_exclusive(lock)
        try:
            client = connect()
        except (OSError, ValueError, KeyError):
            clear_endpoint()
            log = (ROOT / "runtime.log").open("ab")
            spawn_server(log, python)
            deadline = time.monotonic() + 60
            while True:
                try:
                    client = connect()
                    break
                except (OSError, ValueError, KeyError):
                    if time.monotonic() >= deadline:
                        raise RuntimeError("Local speech could not start. See runtime.log.")
                    time.sleep(.1)
    return client


def request(payload, python=None):
    with connected_client(python) as client:
        client.sendall(json.dumps(payload).encode() + b"\n")
        with client.makefile("rb") as reply:
            for line in reply:
                result = json.loads(line)
                if result.get("progress"):
                    print(result["progress"], file=sys.stderr, flush=True)
                elif "error" in result:
                    raise RuntimeError(result["error"])
                else:
                    return result
    raise RuntimeError("Local speech closed without a result.")


def write_frame(sock, kind, body=b""):
    sock.sendall(FRAME.pack(kind, len(body)) + body)


def read_frame(stream):
    head = stream.read(FRAME.size)
    if len(head) != FRAME.size:
        raise RuntimeError("Local speech stream ended early.")
    kind, size = FRAME.unpack(head)
    if size > MAX_FRAME_BYTES:
        raise RuntimeError("Local speech sent an oversized frame.")
    body = stream.read(size)
    if len(body) != size:
        raise RuntimeError("Local speech stream ended early.")
    return kind, body


def stream(payload, python=None):
    """Yield ("header", info) then ("pcm", bytes) pieces of one streamed Pocket utterance.

    Returns at the end frame. Leaving the generator early closes the socket, which
    cancels generation in the helper. A helper error or a truncated stream raises.
    """
    with connected_client(python) as client:
        client.sendall(json.dumps(dict(payload, operation="stream")).encode() + b"\n")
        with client.makefile("rb") as reply:
            if reply.peek(1)[:1] == b"{":  # a JSON line means the helper refused the request
                refusal = json.loads(reply.readline())
                raise RuntimeError(refusal.get("error", "Local speech refused the request."))
            while True:
                kind, body = read_frame(reply)
                if kind == b"H":
                    yield "header", json.loads(body)
                elif kind == b"P":
                    yield "pcm", body
                elif kind == b"E":
                    return
                elif kind == b"X":
                    raise RuntimeError(body.decode("utf-8", "replace"))
                else:
                    raise RuntimeError("Local speech sent an unknown frame.")


def pocket_preset_path(root, language):
    return root / "model/languages" / language / "embeddings/alba.safetensors"


def embedding_key(manifest, language):
    """Identity of one clone embedding: reference digest, model revision, language, preprocessing."""
    material = "\n".join([manifest["wavSha256"], manifest.get("modelRevision", ""), language, str(PREPROCESS_VERSION)])
    return hashlib.sha256(material.encode()).hexdigest()


def prune_embeddings(directory, keep):
    """Drop every embedding except the current one; changed or deleted references never linger."""
    for entry in directory.glob("*.safetensors"):
        if entry.name != keep:
            entry.unlink(missing_ok=True)


def _save_state(state, path):
    from pocket_tts import export_model_state
    export_model_state(state, path)


def pocket_prompt(model, manifest, root, language, save=_save_state):
    """Voice state for one Pocket reference, reusing a persistent local embedding.

    A preset manifest only ever uses the packaged Alba embedding. A clone manifest
    never falls back to that preset: if cloning is unavailable it raises.
    """
    if manifest.get("voiceMode") == "preset":
        return model.get_state_for_audio_prompt(pocket_preset_path(root, language))
    if not getattr(model, "has_voice_cloning", False):
        raise RuntimeError("This voice needs cloning weights your Hugging Face account cannot access. Reinstall it or choose the built-in voice.")
    directory = root / "embeddings"
    directory.mkdir(parents=True, exist_ok=True, mode=0o700)
    key = embedding_key(manifest, language)
    cache = directory / f"{key}.safetensors"
    if cache.is_file():
        try:
            return model.get_state_for_audio_prompt(cache)
        except Exception:
            cache.unlink(missing_ok=True)  # corrupt entry: recompute from the installed reference
    filename = manifest.get("wavFile", "reference.wav")
    if Path(filename).name != filename or not filename.endswith(".wav"):
        raise ValueError("Invalid local voice reference.")
    ref = root / filename
    if hashlib.sha256(ref.read_bytes()).hexdigest() != manifest["wavSha256"]:
        raise ValueError("The voice reference changed; reinstall the reference.")
    state = model.get_state_for_audio_prompt(ref)
    partial = directory / f"{key}.partial.safetensors"
    try:
        save(state, partial)
        os.replace(partial, cache)
    except Exception:
        partial.unlink(missing_ok=True)  # the state still serves this request
        return state
    prune_embeddings(directory, cache.name)
    return state


def stream_pocket(model, prompt, payload, client):
    """Write one Pocket utterance as H, P..., then exactly one terminal E or X frame.

    Chunks are sent as generated, so the first audio reaches the client before the
    sentence finishes. A vanished client ends generation with no terminal frame,
    because there is no one left to read it.
    """
    try:
        _stream_pocket(model, prompt, payload, client)
    except Exception as error:
        with contextlib.suppress(OSError):
            write_frame(client, b"X", str(error).encode("utf-8"))


# Pocket reads at most 50 tokens at once and may skip words in anything longer.
POCKET_TOKENS = 45


def pocket_phrases(count, text, limit=POCKET_TOKENS):
    """Pieces of `text` Pocket can read whole, cut at a clause where there is one."""
    phrases, words = [], text.split()
    while words:
        size = len(words)
        while size > 1 and count(" ".join(words[:size])) > limit:
            size -= 1
        if size < len(words):
            clause = next((at for at in range(size, size // 3, -1) if words[at - 1][-1] in ".!?,;:\u2013\u2014"), size)
            size = clause
        phrases.append(" ".join(words[:size]))
        words = words[size:]
    return phrases


def pocket_audio(model, prompt, text, stop):
    """One utterance, every word of it, without the clipped extra sound after short phrases."""
    tokenizer = model.flow_lm.conditioner.tokenizer
    for phrase in pocket_phrases(lambda value: len(tokenizer(value)[0]), text):
        if stop.is_set():
            return
        yield from model.generate_audio_stream(prompt, phrase, frames_after_eos=2, stop=stop)


def _stream_pocket(model, prompt, payload, client):
    import numpy as np
    text = payload.get("text", "").strip()
    if not text or len(text) > 800:
        raise ValueError("Streamed speech text must be 1 to 800 characters.")
    if float(payload.get("speed", 1)) != 1:
        raise ValueError("Streamed speech runs at speed 1.")

    def peer_closed():
        return bool(select.select([client], [], [], 0)[0]) and not client.recv(1, socket.MSG_PEEK)

    write_frame(client, b"H", json.dumps({"sampleRate": model.sample_rate, "channels": 1,
                                          "sampleFormat": "s16le"}).encode())
    cancelled = threading.Event()
    samples = 0
    try:
        for chunk in pocket_audio(model, prompt, text, cancelled):
            if peer_closed():
                return
            audio = chunk.detach().cpu().numpy().reshape(-1)
            if not np.isfinite(audio).all():
                raise ValueError("Speech engine generated invalid audio.")
            pcm = (np.clip(audio, -1, 1) * 32767).astype("<i2")
            write_frame(client, b"P", pcm.tobytes())
            samples += pcm.size
    finally:
        cancelled.set()
    if samples == 0:
        raise ValueError("Speech engine generated no audio.")
    write_frame(client, b"E", json.dumps({"samples": samples}).encode())


def serve():
    import numpy as np
    import soundfile as sf
    import torch
    model = prompt = None
    model_identity = None
    prompt_identity = None
    token = secrets.token_hex(32)
    with socket.socket(socket.AF_INET if WINDOWS else socket.AF_UNIX) as server:
        if WINDOWS:
            server.bind(("127.0.0.1", 0))
            temporary = ROOT / ("voice-endpoint-" + secrets.token_hex(8) + ".tmp")
            temporary.write_text(json.dumps({"port": server.getsockname()[1], "token": token}))
            os.replace(temporary, ENDPOINT)
        else:
            server.bind(str(SOCKET))
            os.chmod(SOCKET, 0o600)
        server.listen(8)
        server.settimeout(3600)
        try:
            while True:
                try:
                    client, _ = server.accept()
                except socket.timeout:
                    break
                if WINDOWS and not authenticated(client, token):
                    client.close()
                    continue
                with client:
                    alive = threading.Event()
                    alive.set()
                    send_lock = threading.Lock()

                    def send(value, peer=client, active=alive, guard=send_lock):
                        with guard:
                            try:
                                peer.sendall(json.dumps(value).encode() + b"\n")
                            except OSError:
                                active.clear()

                    def heartbeat(active=alive, emit=send):
                        while active.is_set():
                            time.sleep(5)
                            if active.is_set():
                                emit({"progress": "Speech is generating locally…"})

                    streaming = False
                    try:
                        client.settimeout(15)
                        data = b""
                        while not data.endswith(b"\n"):
                            chunk = client.recv(65536)
                            if not chunk:
                                break
                            data += chunk
                            if len(data) > 100_000:
                                raise ValueError("Speech request is too large.")
                        client.settimeout(None)
                        if not data:
                            continue
                        payload = json.loads(data)
                        if payload["operation"] == "shutdown":
                            send({"stopped": True})
                            return
                        if select.select([client], [], [], 0)[0] and not client.recv(1, socket.MSG_PEEK):
                            continue  # cancelled while waiting for the preceding inference
                        # Framed replies carry no JSON progress or heartbeat lines.
                        streaming = payload["operation"] == "stream"
                        if not streaming:
                            threading.Thread(target=heartbeat, daemon=True).start()
                        manifest = json.loads((ROOT / "reference.json").read_text(encoding="utf-8"))
                        pocket = manifest.get("engine") == "pocket"
                        revision = manifest.get("modelRevision", MODEL_REVISION)
                        language = manifest.get("language", "english")
                        if pocket and language not in POCKET_LANGUAGES:
                            raise ValueError("Unknown Pocket language in this voice install.")
                        current_model = (pocket, revision, language)
                        if current_model != model_identity:
                            model = prompt = None
                            prompt_identity = None
                            if not streaming:
                                send({"progress": "Loading Pocket TTS on the CPU…" if pocket else "Loading OmniVoice…"})
                            if pocket:
                                from pocket_tts import TTSModel
                                # Pocket sets one thread during import. Leave headroom for STT and the agent.
                                cores = getattr(os, "process_cpu_count", os.cpu_count)() or 2
                                torch.set_num_threads(max(1, min(8, cores // 2)))
                                model = TTSModel.load_model(config=ROOT / "model/config.yaml")
                            else:
                                torch.set_num_threads(4)
                                from omnivoice import OmniVoice, VoiceClonePrompt
                                device = ("mps" if torch.backends.mps.is_available()
                                          else "cuda" if torch.cuda.is_available() else "cpu")
                                model = OmniVoice.from_pretrained(str(ROOT / "model"), device_map=device,
                                                                 dtype=torch.float32 if device == "cpu" else torch.float16)
                            model_identity = current_model
                        identity = hashlib.sha256((manifest.get("wavSha256", "") + manifest.get("text", "") + revision).encode()).hexdigest()
                        if identity != prompt_identity:
                            if pocket:
                                prompt = pocket_prompt(model, manifest, ROOT, language)
                            else:
                                filename = manifest.get("wavFile", "reference.wav")
                                if Path(filename).name != filename or not filename.endswith(".wav"):
                                    raise ValueError("Invalid local voice reference.")
                                ref = ROOT / filename
                                if hashlib.sha256(ref.read_bytes()).hexdigest() != manifest["wavSha256"]:
                                    raise ValueError("The voice reference changed; reinstall the reference.")
                                cache = ROOT / ("prompt-" + identity + ".pt")
                                if cache.exists():
                                    prompt = VoiceClonePrompt.load(str(cache))
                                else:
                                    prompt = model.create_voice_clone_prompt(ref_audio=str(ref), ref_text=manifest["text"])
                                    prompt.save(str(cache))
                            prompt_identity = identity
                        if payload["operation"] == "prepare":
                            send({"ready": True})
                            continue
                        if streaming:
                            if not pocket:
                                raise ValueError("Streaming is available only for Pocket voices.")
                            stream_pocket(model, prompt, payload, client)
                            continue
                        text = payload.get("text", "").strip()
                        speed = float(payload.get("speed", 1))
                        if not text or len(text) > 20_000 or not .5 <= speed <= 2:
                            raise ValueError("Invalid speech text or speed.")
                        output = Path(payload["output"])
                        if not output.is_absolute() or output.suffix != ".wav":
                            raise ValueError("Speech output must be an absolute WAV path.")
                        started = time.monotonic()
                        first_audio = None
                        if not streaming:
                            send({"progress": "Generating speech locally…"})
                        if pocket:
                            cancelled = threading.Event()
                            try:
                                if len(text) > 800:
                                    audio = generate_pocket_audio(model, prompt, text, cancelled)
                                else:
                                    chunks = []
                                    for chunk in pocket_audio(model, prompt, text, cancelled):
                                        if not alive.is_set() or (select.select([client], [], [], 0)[0] and not client.recv(1, socket.MSG_PEEK)):
                                            cancelled.set()
                                            break
                                        chunks.append(chunk.detach().cpu().numpy())
                                        if first_audio is None:
                                            first_audio = time.monotonic() - started
                                    audio = np.concatenate(chunks) if chunks else None
                            finally:
                                cancelled.set()
                            if not alive.is_set() or audio is None or (select.select([client], [], [], 0)[0] and not client.recv(1, socket.MSG_PEEK)):
                                continue
                            sample_rate = model.sample_rate
                        else:
                            audio = model.generate(text=text, language="English", voice_clone_prompt=prompt,
                                                   speed=speed, num_step=16)[0]
                            sample_rate = model.sampling_rate
                        if not np.isfinite(audio).all() or len(audio) < 960 or np.abs(audio).max() <= 1e-6:
                            raise ValueError("Speech engine generated invalid or silent audio.")
                        if not alive.is_set() or (select.select([client], [], [], 0)[0] and not client.recv(1, socket.MSG_PEEK)):
                            continue  # cancelled synthesis must not recreate temporary output
                        output.parent.mkdir(parents=True, exist_ok=True)
                        if pocket and speed != 1:
                            import imageio_ffmpeg
                            with tempfile.TemporaryDirectory(dir=output.parent) as work:
                                original = Path(work) / "original.wav"
                                sf.write(str(original), audio, sample_rate, subtype="PCM_16")
                                subprocess.run([imageio_ffmpeg.get_ffmpeg_exe(), "-hide_banner", "-loglevel", "error",
                                                "-y", "-i", str(original), "-af", f"atempo={speed}", str(output)],
                                               check=True, timeout=60)
                        else:
                            sf.write(str(output), audio, sample_rate, subtype="PCM_16")
                        elapsed = time.monotonic() - started
                        print(json.dumps({"event": "speech-render", "firstChunkSeconds": first_audio,
                                          "generationSeconds": elapsed, "threads": torch.get_num_threads()}), flush=True)
                        send({"file_path": str(output), "seconds": sf.info(str(output)).duration,
                              "generationSeconds": elapsed})
                    except Exception as error:
                        if streaming:  # pre-stream refusals still end with one X frame
                            with contextlib.suppress(OSError):
                                write_frame(client, b"X", str(error).encode("utf-8"))
                        else:
                            send({"error": str(error)})
                    finally:
                        alive.clear()
        finally:
            clear_endpoint()


def fade_tail(audio, samples):
    if samples <= 0 or audio.size == 0:
        return audio
    tail = min(samples, audio.shape[-1])
    for index in range(tail):
        gain = 1.0 - (index + 1) / tail
        audio[..., -tail + index] *= gain
    return audio


def split_hermes_speech_chunks(text, maximum=800):
    text = text.strip()
    if not text:
        return []
    if len(text) <= maximum:
        return [text]
    chunks, sentence = [], ""
    for ch in text:
        sentence += ch
        if ch in ".!?。！？":
            chunk = sentence.strip()
            if chunk:
                chunks.extend(split_hermes_words(chunk, maximum) if len(chunk) > maximum else [chunk])
            sentence = ""
    if sentence.strip():
        chunk = sentence.strip()
        chunks.extend(split_hermes_words(chunk, maximum) if len(chunk) > maximum else [chunk])
    return chunks


def split_hermes_words(text, maximum):
    parts, current = [], ""
    for word in text.split():
        candidate = f"{current} {word}".strip()
        if len(candidate) <= maximum:
            current = candidate
            continue
        if current:
            parts.append(current)
        current = word
    if current:
        parts.append(current)
    return parts


def generate_pocket_audio(model, prompt, text, cancelled):
    import numpy as np
    import torch

    text_chunks = split_hermes_speech_chunks(text)
    state = prompt
    sample_rate = model.sample_rate
    fade_samples = max(1, int(sample_rate * 0.008))
    segments = []
    for index, chunk_text in enumerate(text_chunks):
        if cancelled.is_set():
            break
        frames = []
        for frame in pocket_audio(model, state, chunk_text, cancelled):
            if cancelled.is_set():
                break
            frames.append(frame.detach().cpu().numpy())
        if not frames:
            break
        segment = np.concatenate(frames)
        if index + 1 < len(text_chunks):
            segment = fade_tail(segment, fade_samples)
            tail = segment[-sample_rate:] if segment.shape[-1] > sample_rate else segment
            try:
                tensor = torch.from_numpy(np.asarray(tail, dtype=np.float32))
                if tensor.ndim == 1:
                    tensor = tensor.unsqueeze(0)
                state = model.get_state_for_audio_prompt(tensor)
            except Exception:
                state = prompt
        segments.append(segment)
    if not segments:
        return None
    return np.concatenate(segments)


def authenticated(client, token):
    """Any local process can reach a loopback port; only the endpoint file's reader may speak."""
    client.settimeout(5)
    received = b""
    try:
        while not received.endswith(b"\n") and len(received) <= len(token) + 1:
            chunk = client.recv(len(token) + 1 - len(received))
            if not chunk:
                return False
            received += chunk
    except OSError:
        return False
    client.settimeout(None)
    return hmac.compare_digest(received.rstrip(b"\n"), token.encode())


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("operation", choices=["serve", "prepare", "generate", "shutdown"])
    parser.add_argument("--input")
    parser.add_argument("--output")
    parser.add_argument("--speed", type=float, default=1)
    args = parser.parse_args()
    if args.operation == "serve":
        serve()
    elif args.operation == "shutdown":
        # Releasing an idle engine must never start or load it.
        try:
            client = connect()
        except OSError:
            print(json.dumps({"stopped": False}))
            return
        with client:
            client.sendall(b'{"operation":"shutdown"}\n')
            with client.makefile("rb") as reply:
                result = json.loads(reply.readline())
            if result.get("error"):
                raise RuntimeError(result["error"])
            print(json.dumps(result))
    else:
        payload = {"operation": args.operation}
        if args.operation == "generate":
            payload.update(text=Path(args.input).read_text(encoding="utf-8"), output=args.output, speed=args.speed)
        print(json.dumps(request(payload)))


if __name__ == "__main__":
    main()
