"""Version-qualified use of Hermes' own config writer and TTS command contract."""
import argparse
import inspect
import json
import os
from pathlib import Path
import shlex
import subprocess
import sys

WINDOWS = os.name == "nt"
HERMES_MAX_SPEECH_CHARS = 800


def terminal_punctuation(text: str) -> str:
    text = text.strip()
    if not text:
        return ""
    if text[-1] in ".!?,;:-\u2013\u2014":
        return text
    return text + "."


def split_speech_text(text: str, maximum: int = HERMES_MAX_SPEECH_CHARS) -> list[str]:
    trimmed = text.strip()
    if not trimmed:
        return []
    if len(trimmed) <= maximum:
        return [terminal_punctuation(trimmed)]
    chunks: list[str] = []
    current = ""
    sentence = ""
    for ch in trimmed:
        sentence += ch
        if ch in ".!?。！？":
            normalized = terminal_punctuation(sentence.strip())
            if normalized:
                if len(normalized) <= maximum:
                    chunks.append(normalized)
                else:
                    chunks.extend(split_words(normalized, maximum))
            sentence = ""
    if sentence.strip():
        normalized = terminal_punctuation(sentence.strip())
        if len(normalized) <= maximum:
            chunks.append(normalized)
        else:
            chunks.extend(split_words(normalized, maximum))
    return chunks


def split_words(text: str, maximum: int) -> list[str]:
    parts: list[str] = []
    current = ""
    for word in text.split():
        candidate = f"{current} {word}".strip()
        if len(candidate) <= maximum:
            current = candidate
            continue
        if current:
            parts.append(terminal_punctuation(current))
        current = word
    if current:
        parts.append(terminal_punctuation(current))
    return parts


def qualify():
    from hermes_cli.config import save_config
    from tools.tts_tool import text_to_speech_tool
    from speech.command_provider import render_command_template
    if "merge_existing" not in inspect.signature(save_config).parameters:
        raise RuntimeError("This Hermes version lacks safe partial TTS configuration.")
    if "text" not in inspect.signature(text_to_speech_tool).parameters:
        raise RuntimeError("This Hermes version lacks the required TTS provider contract.")
    # Hermes quotes placeholders for its shell: POSIX sh, or cmd.exe on Windows.
    if render_command_template("{input_path}", {"input_path": "a b"}) != ('"a b"' if WINDOWS else "'a b'"):
        raise RuntimeError("Hermes command-provider quoting contract is incompatible.")
    return save_config, text_to_speech_tool


POCKET_PLUGIN_CONFIG = "assistant-pocket-tts.json"


def speech_python(root):
    # Hermes PM and the speech engines use different Python ABIs. Isolated
    # startup ignores inherited PYTHONPATH/PYTHONHOME before loading packages.
    return root / ("runtime/Scripts/python.exe" if WINDOWS else "runtime/bin/python")


def configure_pocket(root):
    """Select Pocket as Hermes' plugin TTS provider, which streams PCM.

    The plugin (hermes_voice.py) reads its speech runtime from a JSON file in the
    Hermes home. The command entry is deleted by a full config write, because a
    partial save cannot remove keys.
    """
    from hermes_cli.config import read_raw_config, save_config
    raw = read_raw_config()
    tts = raw.setdefault("tts", {})
    tts["provider"] = "pocket"
    tts["speed"] = 1
    providers = tts.get("providers")
    if isinstance(providers, dict):
        providers.pop("pocket", None)
    save_config(raw)
    home = Path(os.environ["HERMES_HOME"])
    (home / POCKET_PLUGIN_CONFIG).write_text(json.dumps({
        "root": str(root), "python": str(speech_python(root))}), encoding="utf-8")


def configure_provider(save_config, root, provider):
    if provider == "pocket":
        configure_pocket(root)
        return
    python = speech_python(root)
    parts = [str(python), "-I", str(root / "omnivoice_provider.py")]
    command = subprocess.list2cmdline(parts) if WINDOWS else " ".join(shlex.quote(p) for p in parts)
    command += " generate --input {input_path} --output {output_path} --speed {speed}"
    save_config({"tts": {"provider": provider, "speed": 1, "providers": {provider: {
        "type": "command", "command": command, "output_format": "wav", "voice_compatible": False,
        "max_text_length": 800, "timeout_seconds": 600}}}}, merge_existing=True)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("operation", choices=["configure", "serve", "probe"])
    parser.add_argument("--source", required=True)
    parser.add_argument("--home", required=True)
    parser.add_argument("--root", required=True)
    parser.add_argument("--provider", choices=["omnivoice", "pocket"], default="omnivoice")
    args = parser.parse_args()
    os.environ["HERMES_HOME"] = args.home
    sys.path.insert(0, args.source)
    # Only the protocol writes to stdout. Hermes diagnostics go to playback.log.
    replies = sys.stdout
    if args.operation == "serve":
        sys.stdout = sys.stderr
        # Hermes gives a voice it has not loaded to Microsoft's online Edge voice and
        # still reports the selected name. This process speaks only with local
        # engines, so that package must be neither importable nor installed here.
        sys.modules["edge_tts"] = None
        os.environ["HERMES_DISABLE_LAZY_INSTALLS"] = "1"
    save_config, synthesize = qualify()
    root = Path(args.root)
    if args.operation == "configure":
        configure_provider(save_config, root, args.provider)
        print(json.dumps({"configured": True}))
    elif args.operation == "serve":
        for line in sys.stdin.buffer:
            request = json.loads(line)
            # Project the selection even when another client changed Hermes settings.
            configure_provider(save_config, root, args.provider)
            if request["operation"] == "prepare":
                result = {"success": True}
            elif request["operation"] == "generate":
                text, speed = request["text"], request["speed"]
                if not text.strip() or len(text) > HERMES_MAX_SPEECH_CHARS or not .5 <= speed <= 2:
                    raise ValueError("Invalid speech chunk or speed.")
                result = json.loads(synthesize(text, output_path=request["output"], speed=speed))
                if not result.get("success"):
                    raise RuntimeError(f"The local voice did not speak: {result.get('error', 'no reason given')}")
                if result.get("provider") != args.provider:
                    raise RuntimeError("Hermes did not use the selected speech engine.")
            else:
                raise ValueError("Invalid speech operation.")
            print(json.dumps({"success": True, "provider": args.provider}), file=replies, flush=True)
    else:
        print(json.dumps({"compatible": True, "adapterVersion": 1}))


if __name__ == "__main__":
    main()
