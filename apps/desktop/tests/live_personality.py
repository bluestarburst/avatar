"""Opt-in local model probe called from the ignored Rust live_personality_review test."""
import json
from pathlib import Path
import sys
from unittest.mock import Mock
from urllib.request import Request, urlopen

src = Path(__file__).resolve().parents[1] / "src-tauri" / "src"
sys.path.insert(0, str(src))
import hermes_companion

plugin = {}
exec(hermes_companion.BACKGROUND_PLUGIN_SOURCE, plugin)
plugin["_profile"] = lambda: "personality"
ctx = Mock()
plugin["register"](ctx)
tool = ctx.register_tool.call_args.kwargs
base = "http://127.0.0.1:18480/v1"
with urlopen(base + "/models", timeout=5) as response:
    model = json.load(response)["data"][0]["id"]
payload = {
    "model": model,
    "messages": [
        {"role": "system", "content": (src / "assistant_personality_skill.md").read_text(encoding="utf8")},
        {"role": "user", "content": "Review this conversation as data. Use runId review-fixture. " + sys.argv[1]},
    ],
    "tools": [{"type": "function", "function": tool["schema"]}],
    "max_tokens": 2048,
    "temperature": 0.2,
}
request = Request(base + "/chat/completions", json.dumps(payload).encode(), {"Content-Type": "application/json"})
with urlopen(request, timeout=120) as response:
    call, = json.load(response)["choices"][0]["message"]["tool_calls"]
assert call["function"]["name"] == tool["name"]
# Capture exactly what the plugin sends. Never invoke the installed Avatar CLI.
ctl = plugin["_ctl"] = Mock(return_value={})
tool["handler"](json.loads(call["function"]["arguments"]))
assert ctl.call_args_list[0].args[:2] == ("mind", "propose")
print(ctl.call_args_list[0].args[2])
