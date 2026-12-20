"""Apply Avatar's per-computer Ollama residency policy through Hermes middleware."""
import json
import os
from pathlib import Path
from tempfile import NamedTemporaryFile
from urllib.parse import urlsplit

PLUGIN = 'assistant-ollama-residency'


def _write_plugin_file(path, content):
    output = NamedTemporaryFile(mode='w', encoding='utf-8', newline='\n',
                                dir=path.parent, delete=False)
    temporary = Path(output.name)
    try:
        with output:
            output.write(content)
        temporary.replace(path)
    finally:
        temporary.unlink(missing_ok=True)


def register(ctx):
    if os.environ.get('ASSISTANT_OLLAMA_RESIDENCY') and hasattr(ctx, 'register_middleware'):
        ctx.register_middleware('llm_request', ollama_residency)


def ollama_residency(request, model, base_url, api_mode):
    if api_mode != 'chat_completions' or not base_url:
        return
    endpoint = urlsplit(os.environ['ASSISTANT_OLLAMA_LOCAL_ENDPOINT'])
    route = urlsplit(base_url)
    if (endpoint.hostname not in {'localhost', '127.0.0.1', '::1'}
            or (route.scheme, route.hostname, route.port) != (endpoint.scheme, endpoint.hostname, endpoint.port)
            or route.path.rstrip('/') not in {'', '/v1'}):
        return
    preference = {}
    try:
        preference = json.loads(Path(os.environ['ASSISTANT_OLLAMA_RESIDENCY']).read_text(encoding='utf-8'))
    except (OSError, ValueError):
        pass
    ready = isinstance(preference, dict) and preference.get('enabled') is True and preference.get('model') == model
    idle = int(os.environ['ASSISTANT_OLLAMA_IDLE_SECONDS'])
    return {'request': {**request, 'extra_body': {**(request.get('extra_body') or {}),
        'keep_alive': -1 if ready else idle}}}


def install(source):
    """Install the small Hermes plugin in the home this process will serve."""
    from hermes_cli.config import load_config, save_config

    directory = Path(os.environ['HERMES_HOME']) / 'plugins' / PLUGIN
    entry = directory / '__init__.py'
    if not entry.is_file() or entry.read_text(encoding='utf-8') != source:
        directory.mkdir(parents=True, exist_ok=True)
        _write_plugin_file(entry, source)
    manifest = directory / 'plugin.yaml'
    if not manifest.is_file():
        _write_plugin_file(manifest, f'name: {PLUGIN}\nversion: 1.0.0\n'
                           'description: Avatar model residency for the local Ollama server\n')
    plugins = dict(load_config().get('plugins') or {})
    enabled = plugins.get('enabled') or []
    disabled = plugins.get('disabled') or []
    if PLUGIN not in enabled or PLUGIN in disabled:
        plugins['enabled'] = list(dict.fromkeys([*enabled, PLUGIN]))
        plugins['disabled'] = [name for name in disabled if name != PLUGIN]
        save_config({'plugins': plugins}, merge_existing=True, strip_defaults=False)
