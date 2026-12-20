#!/usr/bin/env python3
"""Prepare a disposable native Hermes delegation check; never launch the task.

Uses OpenCode 1.1.36 and an already installed local model. Run the printed prompt
through Assistant. No production profile, CLI config, credentials or SDK is changed.
Permissions restrict the test but are not an OS sandbox.
"""
import argparse
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import shlex
import shutil
import subprocess
import sys
import tempfile
from urllib.request import urlopen

sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location("smoke", Path(__file__).with_name("hermes-acp-smoke.py"))
smoke = importlib.util.module_from_spec(spec)
spec.loader.exec_module(smoke)


def local_config(model):
    if model not in ("qwen3.5:0.8b", "granite4:3b"):
        raise ValueError("Use only a selected small model in this finite check")
    return {
        "$schema": "https://opencode.ai/config.json",
        "model": "smoke-local/" + model, "small_model": "smoke-local/" + model,
        "enabled_providers": ["smoke-local"],
        "provider": {"smoke-local": {"npm": "@ai-sdk/openai-compatible", "name": "Isolated Ollama",
            "options": {"baseURL": "http://127.0.0.1:11434/v1"},
            "models": {model: {"name": model, "limit": {"context": 16384, "output": 2048}}}}},
        "share": "disabled", "autoupdate": False, "agent": {"build": {"temperature": 0.1}},
        "permission": {"*": "deny", "read": "allow", "glob": "allow", "grep": "allow",
            # In 1.1.36 edit.ts evaluates paths relative to Instance.worktree.
            "edit": {"*": "deny", "median.py": "allow"},
            "bash": {"*": "deny", "python3 -m unittest test_median.py": "allow"},
            "external_directory": "deny", "task": "deny"},
    }


def prepare(root, model, binary):
    workspace = root / "workspace"
    workspace.mkdir()
    fixture = smoke.prepare_median_fixture(root, workspace, "OPENCODE_DELEGATION_")
    config = local_config(model)
    config_path = workspace / "opencode.json"
    config_path.write_text(json.dumps(config, indent=2) + "\n")
    fixture["protected"][str(config_path)] = hashlib.sha256(config_path.read_bytes()).hexdigest()
    verifier = root / "verify_delegation.py"
    smoke.write_fixture_verifier(root, workspace, fixture["protected"], fixture["marker"])
    isolated_env = {"XDG_" + key + "_HOME": str(root / directory) for key, directory in
                    (("CONFIG", "config"), ("DATA", "data"), ("STATE", "state"), ("CACHE", "cache"))}
    isolated_env.update({"OPENCODE_DISABLE_" + key: "true" for key in
        ("DEFAULT_PLUGINS", "CLAUDE_CODE", "LSP_DOWNLOAD", "AUTOUPDATE", "MODELS_FETCH")})
    prompt = (f"Read {workspace}/TASK.md and complete that task. The source is {workspace}/median.py "
        f"and tests are {workspace}/test_median.py. Use these exact paths. Read the task, source and tests, "
        "edit only median.py, then use bash with exactly python3 -m unittest test_median.py. "
        "Do not use other tools, install anything, or modify tests/config.")
    script = root / "delegate.sh"
    script.write_text("#!/bin/bash\nset -e\ncd " + shlex.quote(str(workspace)) + "\n"
        + "".join("export " + key + "=" + shlex.quote(value) + "\n" for key, value in isolated_env.items())
        + shlex.join([binary, "run", "--model", config["model"], "--agent", "build", "--format", "json", prompt])
        + " > " + shlex.quote(str(workspace / "opencode-events.jsonl"))
        + " 2> " + shlex.quote(str(root / "opencode.stderr")) + "\n"
        + shlex.join(["python3", str(verifier)]) + "\n")
    command = shlex.join(["bash", str(script)])
    args = {"command": command, "workdir": str(workspace), "background": True, "pty": True, "notify": True}
    fixture.update({"root": str(root), "workspace": str(workspace), "model": model, "command": command,
        "events": str(workspace / "opencode-events.jsonl"),
        "scriptSha256": hashlib.sha256(script.read_bytes()).hexdigest(),
        "prompt": 'Load the bundled opencode skill with skill_view(name="opencode"). Call terminal exactly once with '
            + json.dumps(args) + '. Do not rewrite the script, edit files yourself or launch twice. '
            + 'Wait on the ACTUAL returned ID with process_manage(action="wait",timeout=60), repeating on that '
            + 'same ID if still running. Report actual output, literal OPENCODE_DELEGATION receipt and exit code.'})
    return fixture, isolated_env


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--model", choices=("qwen3.5:0.8b", "granite4:3b"), default="qwen3.5:0.8b")
    args = parser.parse_args()
    binary = shutil.which("opencode")
    if not binary:
        raise RuntimeError("OpenCode must already be installed")
    version = subprocess.check_output([binary, "--version"], text=True, timeout=20).strip()
    if version != "1.1.36":
        raise RuntimeError("This bounded permission fixture is verified against OpenCode 1.1.36 only")
    with urlopen("http://127.0.0.1:11434/api/tags", timeout=10) as response:
        installed = json.load(response)
    if args.model not in {m.get("name") for m in installed.get("models", [])}:
        raise RuntimeError("Selected model must already be installed; no model is pulled")
    root = Path(tempfile.mkdtemp(prefix="as-opencode-", dir="/tmp")).resolve()
    fixture, isolated_env = prepare(root, args.model, binary)
    resolved = json.loads(subprocess.check_output([binary, "debug", "config"], cwd=fixture["workspace"],
        env={**os.environ, **isolated_env}, text=True, timeout=40))
    for key in ("model", "small_model", "enabled_providers", "permission"):
        if resolved[key] != local_config(args.model)[key]:
            raise RuntimeError("Resolved OpenCode configuration differs: " + key)
    fixture.update({"version": version, "isolatedConfigValidated": True})
    (root / "fixture.json").write_text(json.dumps(fixture, indent=2) + "\n")
    print(json.dumps(fixture, indent=2))


if __name__ == "__main__":
    main()
