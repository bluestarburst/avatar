"""Avatar local ACP launch. Only protocol messages may go to stdout."""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
from urllib.parse import urlsplit

NODE = "24.14.0"
PI = "1.10.0"
ADAPTER = "0.0.36"
ENGINE_WAIT = 60  # seconds; Avatar loads its model for up to a minute after it starts
LOCAL_PROVIDER_IDS = ("avatar-llama", "ollama", "llamacpp", "strata")


def write_json(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False, mode="w", encoding="utf8") as f:
        json.dump(data, f)
    os.replace(f.name, path)


def loopback_url(url):
    if not isinstance(url, str) or not url.strip():
        return None
    try:
        parsed = urlsplit(url.rstrip("/"))
        port = parsed.port
    except ValueError:
        return None
    if (parsed.scheme != "http" or parsed.hostname not in ("127.0.0.1", "::1", "localhost")
            or parsed.username or parsed.password or parsed.query or parsed.fragment
            or not port):
        return None
    return parsed.geturl().rstrip("/")


def model_name(value):
    return value.strip() if isinstance(value, str) and value.strip() and len(value.strip()) <= 256 else None


def catalog_reachable(url, name, api_key="local", timeout=2):
    from http.client import HTTPConnection
    parsed = urlsplit(url)
    path = (parsed.path or "").rstrip("/") + "/models"
    conn = HTTPConnection(parsed.hostname, parsed.port, timeout=timeout)
    try:
        headers = {"Authorization": "Bearer " + api_key} if api_key else {}
        conn.request("GET", path or "/models", headers=headers)
        response = conn.getresponse()
        body = response.read(262144)
        if response.status != 200:
            return False
        rows = json.loads(body).get("data")
        return isinstance(rows, list) and any(isinstance(row, dict) and row.get("id") == name for row in rows)
    except Exception:
        return False
    finally:
        conn.close()


def provider_candidates(config):
    seen = set()
    ordered = []

    def add(url, name):
        url = loopback_url(url)
        name = model_name(name)
        if not url or not name or (url, name) in seen:
            return
        seen.add((url, name))
        ordered.append((url, name))

    model = config.get("model") or {}
    add(model.get("base_url"), model.get("default"))
    providers = config.get("providers") or {}
    for provider_id in LOCAL_PROVIDER_IDS:
        entry = providers.get(provider_id) or {}
        if not isinstance(entry, dict):
            continue
        preferred = entry.get("model") or entry.get("default")
        models = entry.get("models") if isinstance(entry.get("models"), dict) else {}
        names = [preferred] if preferred else []
        names.extend(key for key in models if key not in names)
        for name in names:
            add(entry.get("base_url") or entry.get("url") or entry.get("api"), name)
    return ordered


def local_models(home):
    os.environ["HERMES_HOME"] = str(home)
    from hermes_cli.config import load_config
    candidates = provider_candidates(load_config())
    if not candidates:
        raise ValueError("Select a local OpenAI-compatible model in Avatar first.")
    return candidates


def local_model(home):
    candidates = local_models(home)
    deadline = time.monotonic() + ENGINE_WAIT
    while True:
        for url, name in candidates:
            if catalog_reachable(url, name):
                return url, name
        if time.monotonic() >= deadline:
            break
        time.sleep(1)
    raise ValueError("Avatar's local model is not reachable. Start the local engine in Avatar, then retry.")


def opencode_provider(home):
    # Only Avatar receives the device identity. OpenCode talks to its local
    # adapter. Never fall back to another computer if discovery fails.
    path = home.parent.parent / "inference-client.json"
    if not path.exists():
        url, name = local_model(home)
        return url, "local", {name: {"name": name}}
    from http.client import HTTPConnection
    config = json.loads(path.read_text(encoding="utf8"))
    port = int(config["port"])
    token = config["token"]
    conn = HTTPConnection("127.0.0.1", port, timeout=30)
    try:
        conn.request("GET", "/v1/models", headers={"Authorization": "Bearer " + token})
        response = conn.getresponse()
        body = response.read(262144)
        if response.status != 200:
            detail = ""
            try:
                detail = (json.loads(body).get("error") or {}).get("message") or ""
            except Exception:
                detail = ""
            raise RuntimeError(
                "The enrolled Avatar model host is unavailable."
                + ((" " + detail) if isinstance(detail, str) and detail.strip() else "")
            )
        rows = json.loads(body)["data"]
    finally:
        conn.close()
    models = {}
    for row in rows:
        name = row["id"]
        if not isinstance(name, str) or not name or len(name) > 256 or any(c.isspace() for c in name):
            continue
        models[name] = {"name": name}
        context = row.get("context_length")
        if isinstance(context, int) and 2048 <= context <= 2**24:
            models[name]["limit"] = {"context": context, "output": min(context // 2, 16384)}
    if not models:
        raise RuntimeError("No models are shared on the enrolled Avatar computer.")
    return f"http://127.0.0.1:{port}/v1", token, models


def main(agent, home, executable, setup):
    root = home.parent / "t3-acp"
    if agent == "hermes":
        os.environ["HERMES_HOME"] = str(home)
        # Use Hermes' supported python -m acp_adapter launch surface.
        import runpy
        sys.argv = ["hermes-acp"]
        runpy.run_module("acp_adapter", run_name="__main__", alter_sys=True)
        return
    if agent == "opencode":
        if setup:
            return
        url, token, models = opencode_provider(home)
        name = next(iter(models))
        os.environ.update(OPENCODE_DISABLE_AUTOUPDATE="true", OPENCODE_CONFIG_CONTENT=json.dumps({
            "enabled_providers": ["avatar"], "model": "avatar/" + name,
            "small_model": "avatar/" + name,
            "provider": {"avatar": {"npm": "@ai-sdk/openai-compatible", "name": "Avatar",
                "options": {"baseURL": url, "apiKey": token}, "models": models}}}))
        command = [executable, "acp"]
    elif agent == "pi":
        local_models(home)  # Installing needs a selected model, not a running one.
        prefix = root / ("pi-" + PI + "-" + ADAPTER)
        modules = prefix / "node_modules"
        adapter = modules / "pi-acp/dist/index.js"
        pi = modules / ".bin" / ("pi.cmd" if os.name == "nt" else "pi")
        runtime = root / ("node-" + NODE)
        wheel = runtime / "nodejs_wheel"
        node = wheel / ("node.exe" if os.name == "nt" else "bin/node")
        npm = wheel / "lib/node_modules/npm/bin/npm-cli.js"
        if setup and not (node.is_file() and npm.is_file()):
            subprocess.run([executable, "pip", "install", "--no-config", "--no-deps",
                            "--only-binary", ":all:", "--python", sys.executable,
                            "--target", str(runtime), "--index-url", "https://pypi.org/simple",
                            "nodejs-wheel-binaries==" + NODE], check=True, timeout=180, stdout=sys.stderr)
        os.environ["PATH"] = str(node.parent) + os.pathsep + os.environ.get("PATH", "")
        if setup and not (adapter.is_file() and pi.is_file()):
            root.mkdir(parents=True, exist_ok=True)
            with tempfile.TemporaryDirectory(dir=root) as tmp:
                subprocess.run([str(node), str(npm), "install", "--ignore-scripts", "--no-audit", "--no-fund",
                                "pi-acp@" + ADAPTER, "@earendil-works/pi-coding-agent@" + PI],
                               cwd=tmp, check=True, timeout=180, stdout=sys.stderr)
                prefix.mkdir(exist_ok=True)
                if modules.exists():
                    modules.rename(Path(tmp) / "incomplete")
                (Path(tmp) / "node_modules").rename(modules)
        if setup:
            return
        url, name = local_model(home)
        state = root / "pi-agent"
        write_json(state / "models.json", {"providers": {"avatar": {
            "baseUrl": url, "api": "openai-completions", "apiKey": "local",
            "models": [{"id": name, "name": name}]}}})
        write_json(state / "settings.json", {"defaultProvider": "avatar", "defaultModel": name,
                                            "enabledModels": ["avatar/" + name]})
        os.environ.update(PI_CODING_AGENT_DIR=str(state), PI_ACP_PI_COMMAND=str(pi),
                          PI_OFFLINE="1", PI_SKIP_VERSION_CHECK="1")
        command = [str(node), str(adapter)]
    else:
        raise ValueError("Unknown Avatar agent")
    if os.name != "nt":
        os.execvp(command[0], command)
    raise SystemExit(subprocess.call(command))


if __name__ == "__main__":
    main(sys.argv[1], Path(sys.argv[2]), sys.argv[3], "--setup" in sys.argv[4:])
