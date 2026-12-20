"""Opt-in installed voice test. Only synthetic phrases are written to the output directory."""
import argparse
import importlib.util
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import wave

import numpy as np

SRC = Path(__file__).resolve().parents[1] / "src-tauri/src"
sys.path.insert(0, str(SRC))
from hermes_voice_stt import ParakeetEngine

PHRASES = [
    ("The weather is sunny today.", {"weather", "sunny", "today"}),
    ("Please schedule a meeting for Friday at four.", {"schedule", "meeting", "friday"}),
]


def capture(path, engine, required):
    with wave.open(str(path)) as wav:
        if wav.getsampwidth() != 2 or wav.getnchannels() != 1:
            raise ValueError("Expected mono PCM16 speech")
        rate = wav.getframerate()
        samples = np.frombuffer(wav.readframes(wav.getnframes()), dtype="<i2").astype(np.float32) / 32768
        if len(samples) != wav.getnframes() or not 0.4 <= len(samples) / rate <= 20:
            raise ValueError("Truncated or implausibly long speech")
    rms = float(np.sqrt(np.mean(np.square(samples - samples.mean()))))
    clipped = float(np.mean(np.abs(samples) >= .999))
    if rms < .001 or clipped > .02:
        raise ValueError(f"Silent or clipped output: rms={rms}, clipped={clipped}")
    heard = engine.transcribe_file(path)
    missing = required - set(re.findall(r"[a-z]+", heard.lower()))
    if missing:
        raise ValueError(f"Missing {sorted(missing)} in {heard!r}")
    return dict(file=path.name, rate=rate, duration=len(samples) / rate, rms=rms,
                clippedFraction=clipped, transcript=heard)


def run(args):
    installed = args.data / "speech" / args.engine
    interpreter = installed / ("runtime/Scripts/python.exe" if os.name == "nt" else "runtime/bin/python")
    if not interpreter.is_file() or not (installed / "reference.json").is_file():
        raise SystemExit(f"Install {args.engine} on this host before running this check")
    os.environ["ASSISTANT_SPEECH_MODELS_ROOT"] = str(args.data / "speech-models")
    recognizer = ParakeetEngine()
    recognizer.warm()
    args.output.mkdir(parents=True, exist_ok=False)
    mode = json.loads((installed / "reference.json").read_text(encoding="utf-8")).get("voiceMode", "clone")
    report = dict(engine=args.engine, voiceMode=mode, clips=[], passed=False)
    try:
        with tempfile.TemporaryDirectory(prefix="avatar-speech-") as temp:
            root = Path(temp) / args.engine
            root.mkdir()
            # Only model files are shared, read-only by the inference process.
            # The socket, config, prompt cache and Hermes profile are disposable.
            shutil.copytree(installed / "model", root / "model", copy_function=os.link)
            for reference in installed.glob("reference*"):
                if reference.is_file():
                    shutil.copyfile(reference, root / reference.name)
            provider = root / "omnivoice_provider.py"
            shutil.copyfile(SRC / provider.name, provider)
            home = Path(temp) / "home"
            home.mkdir()
            env = dict(os.environ, HERMES_HOME=str(home), HF_HUB_OFFLINE="1", PYTHONUTF8="1")
            for key in ("HERMES_PROFILE", "HERMES_CONFIG", "HERMES_CONFIG_PATH", "ASSISTANT_HERMES_ROOT"):
                env.pop(key, None)
            # Hermes invokes the provider's stdlib client. Only the owned server needs weights.
            subprocess.run([sys.executable, "-m", "venv", "--without-pip", root / "runtime"],
                           check=True, timeout=60, env=env)
            spec = importlib.util.spec_from_file_location("capture_provider", provider)
            client = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(client)
            if os.name != "nt":
                client.SOCKET_DIR.mkdir(mode=0o700)
            try:
                with (args.output / "runtime.log").open("wb") as log:
                    start = time.monotonic()
                    server = subprocess.Popen([interpreter, "-I", provider, "serve"], env=env,
                                              stdout=log, stderr=log, stdin=subprocess.DEVNULL)
                    try:
                        while True:
                            if server.poll() is not None or time.monotonic() - start > 60:
                                raise RuntimeError("Provider startup failed. Inspect runtime.log")
                            try:
                                with client.connect() as connection:
                                    connection.settimeout(120)
                                    connection.sendall(b'{"operation":"prepare"}\n')
                                    with connection.makefile("rb") as response:
                                        for line in response:
                                            event = json.loads(line)
                                            if event.get("error"):
                                                raise RuntimeError(event["error"])
                                            if event.get("ready"):
                                                break
                                        else:
                                            raise RuntimeError("Provider closed before warmup")
                                break
                            except (FileNotFoundError, ConnectionRefusedError):
                                time.sleep(.1)
                        helper = subprocess.Popen([sys.executable, SRC / "hermes_tts.py", "serve",
                            "--root", root, "--home", home, "--provider", args.engine,
                            "--source", args.hermes_source], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                            env=env, stderr=log)

                        def send(request):
                            timer = threading.Timer(120, helper.kill)
                            timer.start()
                            try:
                                helper.stdin.write(json.dumps(request).encode() + b"\n")
                                helper.stdin.flush()
                                reply = helper.stdout.readline()
                                if not reply or json.loads(reply) != {"success": True, "provider": args.engine}:
                                    raise RuntimeError("Hermes render failed. Inspect runtime.log")
                            finally:
                                timer.cancel()
                                timer.join()

                        try:
                            send({"operation": "prepare"})
                            report["prepareSeconds"] = time.monotonic() - start
                            for index, (phrase, words) in enumerate(PHRASES, 1):
                                path = args.output / f"reply-{index}.wav"
                                started = time.monotonic()
                                send({"operation": "generate", "output": str(path), "text": phrase, "speed": 1})
                                elapsed = time.monotonic() - started
                                clip = capture(path, recognizer, words)
                                timings = [json.loads(line) for line in (args.output / "runtime.log").read_text(
                                    encoding="utf-8", errors="replace").splitlines() if line.startswith('{"event": "speech-render"')]
                                if len(timings) != index:
                                    raise RuntimeError("Missing or duplicate provider render")
                                timing = timings[-1]
                                clip.update(phrase=phrase, renderSeconds=elapsed, **timing,
                                            outsideProviderSeconds=elapsed - timing["generationSeconds"])
                                report["clips"].append(clip)
                                if elapsed > args.max_seconds:
                                    raise TimeoutError(f"Reply {index} took {elapsed:.2f}s, budget {args.max_seconds}s")
                        finally:
                            helper.stdin.close()
                            try:
                                helper.wait(timeout=5)
                            except subprocess.TimeoutExpired:
                                helper.kill()
                                helper.wait()
                            helper.stdout.close()
                        report["passed"] = True
                    finally:
                        if server.poll() is None:
                            server.terminate()
                            try:
                                server.wait(timeout=5)
                            except subprocess.TimeoutExpired:
                                server.kill()
                                server.wait()
            finally:
                client.clear_endpoint()
                if os.name != "nt":
                    client.SOCKET_DIR.rmdir()
    finally:
        (args.output / "report.json").write_text(json.dumps(report, indent=2), encoding="utf-8")
        print(json.dumps(report, indent=2))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("data", "hermes-source", "output"):
        parser.add_argument("--" + name, required=True, type=lambda path: Path(path).resolve())
    parser.add_argument("--engine", choices=("pocket", "omnivoice"), required=True)
    parser.add_argument("--max-seconds", type=float, default=30, help="Warm render budget per sentence")
    run(parser.parse_args())
