"""Source-qualified native Hermes model management carried by privileged ACP IPC.

Only allowlisted nonsecret projections leave this process. Credential lifecycle,
OAuth pollers, catalogs, provider resolution and model assignment remain Hermes'.
"""
import asyncio
import contextlib
import contextvars
import hashlib
import json
import os
from pathlib import Path
import re
import sys
import threading

PROFILES = ('default', 'assistant-companion')
PROFILE_PURPOSES = {
    'assistant-companion': 'conversation', 'default': 'workers',
}
PLANNING_SLOTS = ('goal_judge', 'kanban_decomposer')
# Hermes' minimum window, and the server default of an Ollama Assistant starts.
OLLAMA_CONTEXT = 65536
# Providers that run on this computer, where reasoning costs wall-clock time.
LOCAL_PROVIDERS = ('ollama', 'llamacpp', 'strata', 'avatar-llama')
PURPOSES = ('conversation', 'planning', 'workers', 'vision', 'coding', 'research')
CONNECTIONS = {
    'ollama': ('ollama', 'Ollama', 'local', None),
    'llamacpp': ('llamacpp', 'Hermes built-in', 'local', None),
    'avatar-llama': ('avatar-llama', 'Avatar llama.cpp', 'local', None),
    'nous': ('nous', 'Nous Portal', 'oauth', None),
    'nvidia': ('nvidia', 'NVIDIA', 'api_key', 'NVIDIA_API_KEY'),
    # Hermes moved its own Gemini provider into an optional plugin; Google's
    # OpenAI-compatible endpoint needs none.
    'gemini': ('assistant-gemini', 'Google Gemini', 'api_key', 'GEMINI_API_KEY'),
    'anthropic': ('anthropic', 'Anthropic', 'api_key', 'ANTHROPIC_API_KEY'),
    'openai-api': ('openai-api', 'OpenAI API', 'api_key', 'OPENAI_API_KEY'),
    'openrouter': ('openrouter', 'OpenRouter', 'api_key', 'OPENROUTER_API_KEY'),
    'xai': ('xai', 'xAI', 'api_key', 'XAI_API_KEY'),
    'deepseek': ('deepseek', 'DeepSeek', 'api_key', 'DEEPSEEK_API_KEY'),
    'openai-codex': ('openai-codex', 'ChatGPT / Codex', 'oauth', None),
    'cloudflare': ('assistant-cloudflare', 'Cloudflare Workers AI', 'api_key', 'ASSISTANT_CLOUDFLARE_API_KEY'),
}
# Custom endpoints Avatar itself registers. Anything else (SSH tunnels to a
# peer desktop, agent-written Edge0 entries, …) is pruned on reconcile.
MANAGED_CUSTOM_ENDPOINT_IDS = frozenset({'ollama', 'strata', 'avatar-llama', 'assistant-cloudflare', 'assistant-gemini'})
# Online services Avatar registers as named endpoints because Hermes has no built-in provider for them.
ONLINE_ENDPOINT_CONNECTIONS = ('cloudflare', 'gemini')
GEMINI_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta/openai'
GEMINI_DEFAULT_MODEL = 'gemini-flash-latest'
_NOT_A_GEMINI_CHAT_MODEL = re.compile(r'embedding|image|tts|audio|live|robotics|computer-use|veo|lyria')
# Built-in provider/connection IDs that a user-added plug-and-play local engine cannot overwrite.
RESERVED_LOCAL_ENGINE_IDS = frozenset({
    *MANAGED_CUSTOM_ENDPOINT_IDS,
    *CONNECTIONS.keys(),
    *(spec[0] for spec in CONNECTIONS.values()),
    'llamacpp', 'custom', 'local', 'openai', 'openrouter',
})
LOCAL_ENGINE_PRESETS = frozenset({'ollama', 'strata', 'qwengine', 'lmstudio', 'vllm', 'sglang', 'llamacpp', 'mlx', 'custom'})


def local_engines_path():
    return root_home() / 'runtime' / 'assistant-local-engines.json'


def read_local_engines():
    """Read nonsecret user-registered plug-and-play local OpenAI-compatible engines."""
    path = local_engines_path()
    if not path.exists():
        return []
    try:
        raw = json.loads(path.read_text(encoding='utf-8'))
    except (OSError, ValueError):
        return []
    entries = raw.get('engines') if isinstance(raw, dict) else None
    if not isinstance(entries, list):
        return []
    cleaned = []
    for item in entries:
        if not isinstance(item, dict):
            continue
        engine_id = item.get('id')
        base_url = item.get('baseUrl')
        name = item.get('name')
        if (isinstance(engine_id, str) and re.fullmatch(r'[a-z0-9][a-z0-9_-]{0,47}', engine_id)
                and isinstance(base_url, str) and base_url and isinstance(name, str) and name.strip()):
            cleaned.append(dict(item))
    return cleaned[:32]


def write_local_engines(entries):
    from utils import atomic_json_write
    path = local_engines_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    atomic_json_write(path, {'version': 1, 'engines': entries[:32]}, mode=0o600, fsync_dir=True)


def registered_local_engine_ids():
    return frozenset(entry['id'] for entry in read_local_engines())


def is_local_provider(provider):
    if not isinstance(provider, str) or not provider:
        return False
    slug = provider.removeprefix('custom:')
    return slug in LOCAL_PROVIDERS or slug in registered_local_engine_ids()


def managed_custom_endpoint(endpoint_id):
    if not isinstance(endpoint_id, str) or not endpoint_id:
        return False
    if endpoint_id in MANAGED_CUSTOM_ENDPOINT_IDS or endpoint_id in CONNECTIONS or endpoint_id in registered_local_engine_ids():
        return True
    return endpoint_id.startswith('assistant-paired-')


_LOCK = threading.RLock()
_VALIDATION_SCOPE = contextvars.ContextVar('assistant_model_validation', default=False)


class AdapterValidationError(ValueError):
    pass


def root_home():
    return Path(os.environ.get('ASSISTANT_HERMES_ROOT') or os.environ['HERMES_HOME']).resolve()


def configuration_path():
    return root_home() / 'runtime' / 'assistant-team.json'


def role_routing_path():
    return root_home() / 'runtime' / 'assistant-role-routing.json'


def _validate_role_execution_target(target):
    if not isinstance(target, dict) or set(target) != {'deviceId', 'model'}:
        raise AdapterValidationError('Invalid profile execution target')
    device_id = target.get('deviceId')
    if not isinstance(device_id, str) or not 1 <= len(device_id) <= 256 or any(c.isspace() or ord(c) < 32 for c in device_id):
        raise AdapterValidationError('Choose a valid target device ID')
    validate_reference(target.get('model'))
    return {'deviceId': device_id, 'model': dict(target['model'])}


def validate_role_routing(value):
    if not isinstance(value, dict) or set(value) != {'version', 'profiles'} or value.get('version') != 1:
        raise AdapterValidationError('Invalid role routing configuration')
    profiles = value.get('profiles')
    if not isinstance(profiles, dict) or len(profiles) > 128:
        raise AdapterValidationError('Invalid profile routing map')
    normalized = {}
    for profile_id, entry in profiles.items():
        if not isinstance(profile_id, str) or not re.fullmatch(r'[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}', profile_id):
            raise AdapterValidationError('Invalid profile ID in routing configuration')
        if not isinstance(entry, dict) or 'primary' not in entry or set(entry) - {'primary', 'backup'}:
            raise AdapterValidationError('Invalid routing entry for profile')
        clean = {'primary': _validate_role_execution_target(entry['primary'])}
        if entry.get('backup') is not None:
            clean['backup'] = _validate_role_execution_target(entry['backup'])
        normalized[profile_id] = clean
    return {'version': 1, 'profiles': normalized}


def read_role_routing():
    path = role_routing_path()
    if not path.exists():
        return {'version': 1, 'profiles': {}}
    try:
        value = json.loads(path.read_text(encoding='utf-8'))
        return validate_role_routing(value)
    except (OSError, ValueError, AdapterValidationError):
        return {'version': 1, 'profiles': {}}


def all_existing_profiles():
    """Return every existing Hermes profile ID on this host (default + built-ins + specialists/custom)."""
    profiles = ['default']
    try:
        from hermes_cli.profiles import list_profiles
        for item in list_profiles(lazy_skill_count=True):
            if item.name not in profiles:
                profiles.append(item.name)
    except Exception:
        for name in scoped_profiles():
            if name not in profiles:
                profiles.append(name)
    return profiles


def _sync_local_profile_routing(routing, local_device_id=None, apply_primary=False):
    """Sync same-host backup models into Hermes' native fallback_providers and optional local primary models."""
    existing = set(all_existing_profiles())
    from hermes_cli.config import save_config
    from hermes_cli.web_server_profiles import _config_profile_scope

    for profile_id, entry in routing['profiles'].items():
        if profile_id not in existing:
            continue
        primary = entry['primary']
        backup = entry.get('backup')
        primary_is_local = local_device_id is None or primary['deviceId'] == local_device_id
        if not primary_is_local:
            continue

        if apply_primary and primary['model']['provider'] != 'llamacpp':
            from hermes_cli.web_models import ModelAssignment
            from hermes_cli.web_routers.models import set_model_assignment
            ref = primary['model']
            res = asyncio.run(set_model_assignment(
                ModelAssignment(scope='main', provider=ref['provider'], model=ref['model'], confirm_expensive_model=True),
                profile=profile_id,
            ))
            if not res.get('ok'):
                raise AdapterValidationError(f'Hermes did not accept the model assignment for {profile_id}')
            bind_model_settings(profile_id, ref['provider'])

        same_host_backup = (
            backup is not None
            and backup['deviceId'] == primary['deviceId']
        )
        fallback_entries = (
            [{'provider': backup['model']['provider'], 'model': backup['model']['model']}]
            if same_host_backup else []
        )
        with _config_profile_scope(profile_id):
            save_config({'fallback_providers': fallback_entries, 'fallback_model': None}, merge_existing=True)


def save_role_routing(value, *, local_device_id=None, apply_local_profiles=False):
    """Validate and atomically persist nonsecret per-profile routing (mode 0600)."""
    from utils import atomic_json_write

    clean = validate_role_routing(value)
    if local_device_id is not None and (
        not isinstance(local_device_id, str)
        or not 1 <= len(local_device_id) <= 256
        or any(c.isspace() or ord(c) < 32 for c in local_device_id)
    ):
        raise AdapterValidationError('Invalid local device ID')

    path = role_routing_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    with _LOCK:
        _sync_local_profile_routing(clean, local_device_id=local_device_id, apply_primary=apply_local_profiles)
        atomic_json_write(path, clean, mode=0o600, fsync_dir=True)
    return clean


def execute_role_turn(profile_id, prompt, model_override=None):
    """Execute one bounded turn on a specific Hermes profile without leaking credentials."""
    import time
    from hermes_cli.config import load_config_readonly, load_env, read_user_config_raw, split_model_config_default
    from hermes_cli.web_server_profiles import _config_profile_scope

    if not isinstance(profile_id, str) or not re.fullmatch(r'[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}', profile_id):
        raise AdapterValidationError('Choose a valid Hermes profile ID')
    if profile_id != 'default':
        from hermes_cli.profiles import profile_exists
        if not profile_exists(profile_id):
            raise AdapterValidationError(f'Hermes profile "{profile_id}" does not exist')
    if not isinstance(prompt, str) or not 1 <= len(prompt.strip()) <= 32_000:
        raise AdapterValidationError('Prompt must be between 1 and 32000 characters')
    if model_override is not None:
        validate_reference(model_override)

    install_route_guards()
    from agent.auxiliary_client import call_llm

    started = time.monotonic()
    served_context = None
    with _config_profile_scope(profile_id):
        raw_cfg = read_user_config_raw()
        cfg = load_config_readonly()
        if model_override is not None:
            provider = model_override['provider']
            model_id = model_override['model']
            connection_id = model_override['connectionId']
        else:
            model_cfg = raw_cfg.get('model')
            if isinstance(model_cfg, dict):
                model_id, split_provider = split_model_config_default(model_cfg.get('default'))
                provider = split_provider or model_cfg.get('provider') or ''
            elif isinstance(model_cfg, str) and model_cfg:
                model_id, split_provider = split_model_config_default(model_cfg)
                provider = split_provider or ''
            else:
                model_id, provider = '', ''
            if not model_id or not provider:
                raise AdapterValidationError(f'Profile "{profile_id}" has no configured model')
            connection_id = next((k for k, entry in CONNECTIONS.items() if entry[0] == provider), provider)

        route = {}
        call_provider = provider
        if provider == 'llamacpp':
            from hermes_local_runtime import managed_endpoint, verify_managed_context
            endpoint = managed_endpoint()
            if endpoint is None:
                raise AdapterValidationError('Hermes managed local model server is not running')
            served_context = verify_managed_context(endpoint, model_id)
            route = dict(endpoint)
            call_provider = 'custom'
            connection_id = 'llamacpp'
        elif provider.startswith('assistant-paired-llamacpp') or provider.startswith('custom:assistant-paired-llamacpp'):
            from hermes_local_runtime import loopback_base_url, _probe_loopback_props
            slug = provider.removeprefix('custom:')
            entry = (raw_cfg.get('providers') or {}).get(slug) or (cfg.get('providers') or {}).get(slug) or {}
            base_url = entry.get('base_url')
            key_env = entry.get('key_env') or 'ASSISTANT_PAIRED_LLAMACPP_API_KEY'
            api_key = load_env().get(key_env)
            if not loopback_base_url(base_url) or not api_key:
                raise AdapterValidationError('Paired local model server endpoint is unavailable')
            served_context = _probe_loopback_props(base_url.removesuffix('/v1'), api_key, timeout_s=5.0)
            route = {'base_url': base_url, 'api_key': api_key}
            call_provider = 'custom'
            provider = 'llamacpp'
            connection_id = 'llamacpp'

        messages = [{'role': 'user', 'content': prompt.strip()}]
        options = dict(
            provider=call_provider,
            model=model_id,
            messages=messages,
            timeout=180,
            **route,
        )
        try:
            from hermes_constants import resolve_reasoning_config
            reasoning = resolve_reasoning_config(cfg, model_id)
            if reasoning is not None:
                options['reasoning_config'] = reasoning
        except Exception:
            pass

        response = call_llm(**options)
        choices = getattr(response, 'choices', None) or []
        if not choices:
            raise AdapterValidationError('Model did not return a reply')
        message = getattr(choices[0], 'message', None)
        content = getattr(message, 'content', '')
        if isinstance(content, list):
            reply_text = ''.join(
                part.get('text', '') if isinstance(part, dict) else str(part)
                for part in content
            )
        else:
            reply_text = str(content or '')

    elapsed_ms = round((time.monotonic() - started) * 1000.0, 2)
    ref_provider = provider if provider in {entry[0] for entry in CONNECTIONS.values()} else 'llamacpp'
    ref_conn = connection_id if connection_id in CONNECTIONS else next(
        (k for k, entry in CONNECTIONS.items() if entry[0] == ref_provider), 'llamacpp'
    )
    result = {
        'profileId': profile_id,
        'modelUsed': model_ref(ref_provider, model_id, ref_conn),
        'replyText': reply_text[:65_536],
        'latencyMs': max(0.0, elapsed_ms),
    }
    if type(served_context) is int and served_context > 0:
        result['servedContextTokens'] = served_context
    return result


def qualified():
    from hermes_companion import qualified_release
    return qualified_release()


def install_route_guards():
    """Disable native implicit auxiliary rescue; explicit chains stay native."""
    if not qualified():
        return
    from agent import auxiliary_client as native
    import functools
    for name in ('_try_payment_fallback', '_try_main_agent_model_fallback', '_try_main_fallback_chain'):
        original = getattr(native, name)
        if getattr(original, '_assistant_managed', False):
            continue
        def bind(original=original, name=name):
            @functools.wraps(original)
            def call(*args, **kwargs):
                if configuration_path().exists() or profile_configuration_path().exists() or _VALIDATION_SCOPE.get():
                    # Per-purpose chains are the explicit user choice. Hermes'
                    # last-resort main-agent/discovery hops would violate it.
                    if name != '_try_main_fallback_chain' or (args[0] if args else kwargs.get('task')) in {'vision', 'kanban_decomposer'}:
                        return None, None, ''
                return original(*args, **kwargs)
            call._assistant_managed = True
            return call
        setattr(native, name, bind())
    original_discovery = native._discovery_chain_allowed
    if not getattr(original_discovery, '_assistant_managed', False):
        @functools.wraps(original_discovery)
        def discovery(*args, **kwargs):
            return False if configuration_path().exists() or profile_configuration_path().exists() or _VALIDATION_SCOPE.get() else original_discovery(*args, **kwargs)
        discovery._assistant_managed = True
        native._discovery_chain_allowed = discovery


def model_ref(provider, model, connection=None):
    return {'version': 1, 'provider': provider, 'model': model, 'connectionId': connection or provider}


def validate_reference(ref):
    if not isinstance(ref, dict) or set(ref) != {'version', 'provider', 'model', 'connectionId'} or ref['version'] != 1:
        raise AdapterValidationError('Invalid model reference')
    connection = CONNECTIONS.get(ref['connectionId'])
    if (connection and ref['provider'] != connection[0]) or (not connection and (
            ref['connectionId'] != ref['provider'] or not re.fullmatch(r'[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,159}', ref['provider']))):
        raise AdapterValidationError('Model connection and provider do not match')
    if not isinstance(ref['model'], str) or not 0 < len(ref['model']) <= 160 or any(c.isspace() for c in ref['model']):
        raise AdapterValidationError('Choose an exact model ID')
    return ref


def validate_configuration(value):
    fields = {'version', 'feature', 'enabled', 'assignments', 'goalMaxTurns', 'fallbacks', 'automaticRemoteFallback'}
    if not isinstance(value, dict) or not fields <= set(value) or set(value) - fields - {'modelInheritance'}:
        raise AdapterValidationError('Invalid team configuration')
    if value['version'] != 2 or value['feature'] != 'hermes_bot_team_v1' or type(value['enabled']) is not bool or value['automaticRemoteFallback'] is not False:
        raise AdapterValidationError('Unsupported team configuration')
    if type(value['goalMaxTurns']) is not int or not 1 <= value['goalMaxTurns'] <= 100:
        raise AdapterValidationError('Goal turn budget must be between 1 and 100')
    assignments = value['assignments']
    if not isinstance(assignments, dict) or not set(PURPOSES[:4]) <= set(assignments) or set(assignments) - set(PURPOSES):
        raise AdapterValidationError('Choose the four model assignments')
    for ref in assignments.values():
        validate_reference(ref)
    inheritance = value.get('modelInheritance', {})
    if (not isinstance(inheritance, dict) or set(inheritance) - {'planning', 'vision'}
            or any(type(enabled) is not bool for enabled in inheritance.values())):
        raise AdapterValidationError('Invalid auxiliary model inheritance')
    fallbacks = value['fallbacks']
    if not isinstance(fallbacks, dict) or set(fallbacks) - set(PURPOSES):
        raise AdapterValidationError('Invalid fallback assignments')
    for entries in fallbacks.values():
        if not isinstance(entries, list) or len(entries) > 3:
            raise AdapterValidationError('At most three explicit fallback models')
        for ref in entries:
            validate_reference(ref)


def read_legacy_configuration():
    path = configuration_path()
    if path.exists():
        value = json.loads(path.read_text(encoding='utf-8')); validate_configuration(value)
        return value
    # Migration is a read-only projection. Never replace a session or memory.
    from hermes_companion import read_configuration as read_companion
    old = read_companion()
    from hermes_cli.web_server_profiles import _config_profile_scope
    from hermes_cli.config import load_config
    with _config_profile_scope('default'):
        vision = (load_config().get('auxiliary') or {}).get('vision') or {}
    provider = vision.get('provider', 'ollama')
    connection = next((key for key, entry in CONNECTIONS.items() if entry[0] == provider), 'ollama')
    local = model_ref('ollama', old['workerModel'])
    return {'version': 2, 'feature': 'hermes_bot_team_v1', 'enabled': False,
            'assignments': {'conversation': model_ref('ollama', old['companionModel']), 'planning': local,
                            'workers': local, 'vision': model_ref(CONNECTIONS[connection][0], vision.get('model') or old['workerModel'], connection)},
            'modelInheritance': {'planning': True, 'vision': not bool(vision.get('model'))},
            'goalMaxTurns': 20, 'fallbacks': {}, 'automaticRemoteFallback': False}


def profile_configuration_path():
    return root_home() / 'runtime' / 'assistant-profile-models.json'


def migrate_assignments(legacy):
    """Preserve even dormant selections and fallback chains for rollback."""
    profiles = {}
    for profile, purpose in PROFILE_PURPOSES.items():
        if purpose not in legacy['assignments']:
            continue
        entry = {'model': legacy['assignments'][purpose], 'fallbacks': legacy['fallbacks'].get(purpose, [])}
        for slot in ('planning', 'vision'):
            if slot == 'planning' and profile != 'default':
                continue
            entry[slot] = {
                'override': None if legacy.get('modelInheritance', {}).get(slot) else legacy['assignments'][slot],
                'fallbacks': legacy['fallbacks'].get(slot, []),
            }
        profiles[profile] = entry
    return {'version': 1, 'profiles': profiles}


def configured_profiles():
    path = profile_configuration_path()
    if path.exists():
        return json.loads(path.read_text())['profiles']
    if configuration_path().exists():
        return migrate_assignments(read_legacy_configuration())['profiles']
    return {}


def read_configuration():
    """Compatibility projection for the legacy team's dispatcher and receipts."""
    legacy = read_legacy_configuration()
    if not profile_configuration_path().exists():
        return legacy
    profiles = configured_profiles()
    if not profiles:
        return legacy
    for profile, purpose in PROFILE_PURPOSES.items():
        entry = profiles.get(profile)
        if entry:
            legacy['assignments'][purpose] = entry['model']
            legacy['fallbacks'][purpose] = entry.get('fallbacks', [])
    general = profiles.get('default', {})
    for slot in ('planning', 'vision'):
        auxiliary = general.get(slot, {})
        override = auxiliary.get('override')
        legacy.setdefault('modelInheritance', {})[slot] = override is None
        if override is not None:
            legacy['assignments'][slot] = override
        legacy['fallbacks'][slot] = auxiliary.get('fallbacks', [])
    return legacy


def profile_reference(profile_id, provider=None, model=None):
    entry = configured_profiles().get(profile_id)
    if entry and not profile_configuration_path().exists():
        return entry['model']
    if entry and not (provider and model):
        from hermes_cli.config import load_config
        from hermes_cli.web_server_profiles import _config_profile_scope
        with _config_profile_scope(profile_id):
            native = load_config().get('model') or {}
        provider, model = native.get('provider'), native.get('default')
    if entry and (provider, model) == (entry['model']['provider'], entry['model']['model']):
        return entry['model']
    connection = next((key for key, spec in CONNECTIONS.items() if spec[0] == provider), provider)
    if provider == 'custom' and model and local_ollama_endpoint(profile_base_url(profile_id)):
        # Avatar's setup records local Ollama as Hermes' generic custom endpoint.
        # Present it as the Ollama connection so its local models are selectable.
        provider, connection = CONNECTIONS['ollama'][0], 'ollama'
    return model_ref(provider, model, connection) if connection and model else None


def profile_base_url(profile_id):
    from hermes_cli.config import load_config
    from hermes_cli.web_server_profiles import _config_profile_scope
    try:
        with _config_profile_scope(profile_id):
            native = load_config().get('model') or {}
    except Exception:
        return None
    return native.get('base_url') if isinstance(native, dict) else None


def local_ollama_endpoint(base_url):
    """True for the loopback Ollama API Avatar configures, with or without /v1."""
    from urllib.parse import urlsplit
    if not isinstance(base_url, str):
        return False
    try:
        url = urlsplit(base_url.strip())
        port = url.port
    except ValueError:
        return False
    return (url.scheme in {'http', 'https'} and (url.hostname or '').lower() in {'127.0.0.1', 'localhost', '::1'}
            and port == 11434 and url.path.rstrip('/') in {'', '/v1'})


def public_reference(ref):
    return {key: ref[key] for key in ('connectionId', 'model')} if ref else None


def resolve_profile_reference(selection, connections):
    if not isinstance(selection, dict) or set(selection) != {'connectionId', 'model'}:
        raise AdapterValidationError('Choose a provider connection and exact model')
    if not isinstance(selection['connectionId'], str):
        raise AdapterValidationError('Choose a provider connection')
    connection = connections.get(selection['connectionId'])
    if not connection or (connection['authentication'] == 'local' and selection['model'] not in connection['models']):
        raise AdapterValidationError('Choose a model offered by a connected provider')
    return validate_reference(model_ref(connection['provider'], selection['model'], connection['id']))


def sync_router_profiles(endpoint, is_loopback):
    """Merge only the managed model URL, preserving unrelated profile services."""
    from hermes_cli.config import read_user_config_raw, save_config
    from hermes_cli.web_server_profiles import _config_profile_scope

    changed = 0
    for profile in scoped_profiles():
        with _config_profile_scope(profile):
            model = read_user_config_raw().get('model')
            if not isinstance(model, dict) or str(model.get('provider')).lower() not in {'llamacpp', 'llama.cpp', 'llama-cpp'}:
                continue
            current = model.get('base_url')
            if isinstance(current, str) and current != endpoint and is_loopback(current):
                save_config({'model': {'base_url': endpoint}}, merge_existing=True)
                changed += 1
    return changed


def bind_model_settings(profile, provider):
    """The profile settings that follow from which provider serves its main model.

    Ollama's ``/v1`` API serves the window its server or model is configured with
    (65536 for servers Assistant starts, checked when a model is selected); Hermes
    budgets and compacts from these keys, and no other provider keeps them.
    Context compaction reruns the main model, so a local model does not reason
    there unless the profile says otherwise: thinking made each pass take minutes.
    """
    from hermes_cli.config import get_config_path, read_user_config_raw, require_readable_config_before_write, save_config
    from hermes_cli.web_server_profiles import _config_profile_scope

    with _config_profile_scope(profile):
        compression = (read_user_config_raw().get('auxiliary') or {}).get('compression') or {}
        if is_local_provider(provider) and 'reasoning_effort' not in compression:
            save_config({'auxiliary': {'compression': {'reasoning_effort': 'none'}}}, merge_existing=True)
        if provider == 'ollama':
            save_config({'model': {'context_length': OLLAMA_CONTEXT, 'ollama_num_ctx': OLLAMA_CONTEXT}},
                        merge_existing=True)
            return
        # Hermes keeps ``ollama_num_ctx`` across a switch and would compact any model to it.
        raw = require_readable_config_before_write(get_config_path())
        model = raw.get('model')
        # Local OpenAI-compatible engines (Avatar llama.cpp, Strata, and user-registered
        # BYOE engines) register their real served window on their provider entry; a stale
        # profile-wide ``context_length`` would override it when the server reloads larger/smaller.
        endpoint_governed = provider in {AVATAR_LLAMA_ID, 'strata'} or provider in registered_local_engine_ids()
        stale = ('ollama_num_ctx', 'context_length') if endpoint_governed else ('ollama_num_ctx',)
        if isinstance(model, dict) and any(key in model for key in stale):
            for key in stale:
                model.pop(key, None)
            save_config(raw, strip_defaults=False)


async def apply_profile_models(profile, entry, prepare_local=False):
    """Write through the qualified native profile model API."""
    from hermes_cli.web_routers.models import set_model_assignment
    from hermes_cli.web_models import ModelAssignment
    from hermes_cli.web_server_profiles import _config_profile_scope
    from hermes_cli.config import save_config

    ref = entry['model']
    refs = [ref, *entry.get('fallbacks', [])]
    for slot in ('planning', 'vision'):
        spec = entry.get(slot, {})
        if spec.get('override'):
            refs.extend([spec['override'], *spec.get('fallbacks', [])])
    await asyncio.to_thread(connected_profile_credentials, profile, refs)
    if ref['provider'] == 'llamacpp':
        # Hermes built-in llama.cpp binds through its own runtime owner, not the picker API.
        from hermes_local_runtime import assign_profile_model, managed_endpoint, profile_model_backend, select_profile_local
        if prepare_local and await asyncio.to_thread(managed_endpoint) is None:
            backend = await asyncio.to_thread(profile_model_backend)
            await asyncio.to_thread(select_profile_local, profile, backend, ref['model'], allow_single_catalog_model=True)
        else:
            await asyncio.to_thread(assign_profile_model, profile, ref['model'])
    else:
        accepted = await set_model_assignment(ModelAssignment(scope='main', provider=ref['provider'],
            model=ref['model'], confirm_expensive_model=True), profile=profile)
        if not accepted.get('ok'):
            raise AdapterValidationError('Hermes did not accept the profile model')
        await asyncio.to_thread(bind_model_settings, profile, ref['provider'])

    def native_fallbacks(refs):
        return [{'provider': item['provider'], 'model': item['model']} for item in refs]

    auxiliary = {}
    for slot, tasks in {'planning': PLANNING_SLOTS, 'vision': ('vision',)}.items():
        if slot not in entry:
            continue
        spec = entry[slot]
        override = spec.get('override')
        selected = override or ref
        fallbacks = spec.get('fallbacks', []) if override else entry.get('fallbacks', [])
        for task in tasks:
            auxiliary[task] = {'provider': selected['provider'], 'model': selected['model'],
                'reasoning_effort': 'none' if selected['provider'] == 'ollama' else None,
                'fallback_chain': native_fallbacks(fallbacks)}

    def save():
        with _config_profile_scope(profile):
            changes = {'auxiliary': auxiliary} if auxiliary else {}
            if 'fallbacks' in entry:
                changes.update(fallback_providers=native_fallbacks(entry['fallbacks']), fallback_model=None)
            if changes:
                save_config(changes, merge_existing=True)
    await asyncio.to_thread(save)


def role_reference(configuration, profile):
    purpose = {'assistant-companion': 'conversation', 'default': 'workers'}[profile]
    return configuration['assignments'].get(purpose, configuration['assignments']['workers'])


def scoped_profiles():
    from hermes_cli.profiles import profile_exists
    return [profile for profile in PROFILES if profile == 'default' or profile_exists(profile)]


def acp_model_id(reference):
    """Encode a role reference using Hermes' native ACP picker identity."""
    from hermes_cli.providers import custom_provider_slug
    provider = reference['provider']
    if provider == CONNECTIONS['cloudflare'][0]:
        provider = custom_provider_slug(provider, provider)
    return provider + ':' + reference['model']


def ollama_binding_url(model):
    """The endpoint of a ``model:`` block bound to Ollama, else None."""
    if not isinstance(model, dict) or not model.get('base_url'):
        return None
    if model.get('provider') in {'ollama', 'local', 'custom:ollama'}:
        return model['base_url']
    # Assistant's setup writes Ollama as ``custom``. Hermes identifies the server.
    if model.get('provider') == 'custom':
        from agent.model_metadata import detect_local_server_type
        if detect_local_server_type(model['base_url']) == 'ollama':
            return model['base_url']
    return None


def ensure_local_connection():
    """Hermes' model picker represents Ollama as a named compatible endpoint."""
    from hermes_cli.web_server_profiles import _config_profile_scope
    from hermes_cli.config import load_config
    from hermes_cli.web_models import CustomEndpointUpdate
    from hermes_cli.web_routers.config_env import upsert_custom_endpoint
    with _config_profile_scope('default'):
        config = load_config()
        endpoint = (config.get('providers') or {}).get('ollama', {})
        model = config.get('model') or {}
        base_url = endpoint.get('base_url') or ollama_binding_url(model) or 'http://127.0.0.1:11434/v1'
    for profile in scoped_profiles():
        with _config_profile_scope(profile):
            if (load_config().get('providers') or {}).get('ollama'):
                continue
            upsert_custom_endpoint(CustomEndpointUpdate(id='ollama', name='Ollama', base_url=base_url,
                model='qwen3.5:4b', api_key='no-key-required', api_mode='chat_completions', discover_models=True, make_default=False), profile=profile)


# Strata (github.com/Niko1221/Strata) is an optional external engine the user
# installs and runs; Avatar never installs or starts it. Its server's default address.
STRATA_ENDPOINT = 'http://127.0.0.1:8080'
STRATA_INSTALL_URL = 'https://github.com/Niko1221/Strata#install'
# The family Strata's /health reports, mapped to Avatar's curated family/model keys.
# None is Strata's original Qwen3.8-Flash-Next form.
STRATA_FAMILIES = {
    'qwen4': 'qwen4-35b-a3b',
    'qwen4-35b-a3b': 'qwen4-35b-a3b',
    'inkling2': 'inkling-2-mini',
    'inkling-2-mini': 'inkling-2-mini',
    'ling32': 'ling-3.2-air',
    'ling-3.2-air': 'ling-3.2-air',
    'muse': 'muse-glimmer-1.5-30b',
    'glimmer': 'muse-glimmer-1.5-30b',
    'muse-glimmer': 'muse-glimmer-1.5-30b',
    'dsv41': 'deepseek-v4.1-flash',
    'nemochonk': 'nemochonk-nano-95b',
    'hy4': 'hy4-flash',
    'hy4-flash': 'hy4-flash',
    None: 'qwen',
}
# Families qualified on Strata v0.2.40 for multi-profile concurrent Hermes serving.
STRATA_QUALIFIED_FAMILIES = frozenset({'qwen4-35b-a3b'})


def _http_get_json(url, *, api_key=None, timeout=1.5):
    from urllib.request import ProxyHandler, Request, build_opener
    headers = {'Accept': 'application/json'}
    if api_key and api_key != 'no-key-required':
        headers['Authorization'] = f'Bearer {api_key}'
    try:
        with build_opener(ProxyHandler({})).open(Request(url, headers=headers), timeout=timeout) as response:
            return json.load(response)
    except (OSError, ValueError):
        return None


def _strata_health(base):
    health = _http_get_json(base + '/health', timeout=1.5)
    return health if isinstance(health, dict) and health.get('service') == 'strata' else None


def _strata_loads_on_use(base):
    """Whether Strata unloaded an idle model that it loads again for the next request."""
    models = _http_get_json(base + '/v1/models', timeout=1.5)
    rows = models.get('data') if isinstance(models, dict) else None
    row = rows[0] if isinstance(rows, list) and rows and isinstance(rows[0], dict) else {}
    return row.get('status') == {'value': 'unloaded'}


def _strata_status_meta(base):
    """Best-effort read of Strata's /status for engine version and concurrency slots."""
    data = _http_get_json(base + '/status', timeout=1.5)
    return data if isinstance(data, dict) and data.get('service') == 'strata' else None


def _extract_model_context(entry):
    if not isinstance(entry, dict):
        return None
    for key in ('max_model_len', 'context_length', 'max_context_length'):
        val = entry.get(key)
        if type(val) is int and 1024 <= val <= 4194304:
            return val
    limit = entry.get('limit')
    if isinstance(limit, dict) and type(limit.get('context')) is int and 1024 <= limit['context'] <= 4194304:
        return limit['context']
    meta = entry.get('meta')
    if isinstance(meta, dict):
        for key in ('n_ctx', 'n_ctx_train'):
            val = meta.get(key)
            if type(val) is int and 1024 <= val <= 4194304:
                return val
    return None


def _extract_model_vision(entry):
    if not isinstance(entry, dict):
        return None
    arch = entry.get('architecture')
    if isinstance(arch, dict):
        mods = arch.get('input_modalities')
        if isinstance(mods, list):
            return any(isinstance(m, str) and m.lower() in {'image', 'vision'} for m in mods)
    caps = entry.get('capabilities')
    if isinstance(caps, list):
        return any(isinstance(c, str) and c.lower() in {'vision', 'image', 'images'} for c in caps)
    return None


def _sync_endpoint_profiles(endpoint_id, name, base_url, model, *, context_tokens=None, vision=None,
                            api_key='no-key-required', key_env=None, models_meta=None):
    """Register/update a local OpenAI-compatible custom endpoint across all Hermes profiles."""
    from hermes_cli.web_server_profiles import _config_profile_scope
    from hermes_cli.config import load_config, save_config
    from hermes_cli.web_models import CustomEndpointUpdate
    from hermes_cli.web_routers.config_env import upsert_custom_endpoint

    profiles = all_existing_profiles()
    for profile in profiles:
        with _config_profile_scope(profile):
            entry = (load_config().get('providers') or {}).get(endpoint_id) or {}
            cur_url = (entry.get('base_url') or entry.get('url') or entry.get('api') or '').rstrip('/')
            cur_model = entry.get('model') or entry.get('default')
            cur_ctx = entry.get('context_length')
            cur_name = entry.get('name')
        desired_model = model or cur_model or endpoint_id
        needs_upsert = (
            cur_url != base_url.rstrip('/')
            or cur_model != desired_model
            or cur_name != name
            or (context_tokens is not None and cur_ctx != context_tokens)
        )
        if needs_upsert:
            kwargs = dict(
                id=endpoint_id,
                name=name,
                base_url=base_url,
                model=desired_model,
                api_mode='chat_completions',
                discover_models=True,
                make_default=False,
            )
            if key_env is None:
                kwargs['api_key'] = api_key
            if type(context_tokens) is int and 4096 <= context_tokens <= 4194304:
                kwargs['context_length'] = context_tokens
            upsert_custom_endpoint(CustomEndpointUpdate(**kwargs), profile=profile)
        with _config_profile_scope(profile):
            patch = {}
            if key_env:
                patch['key_env'] = key_env
            model_overrides = {}
            if isinstance(models_meta, dict):
                for m_id, meta in models_meta.items():
                    if isinstance(m_id, str) and m_id and isinstance(meta, dict) and 'supports_vision' in meta:
                        model_overrides[m_id] = {'supports_vision': bool(meta['supports_vision'])}
            elif vision is not None and desired_model:
                model_overrides[desired_model] = {'supports_vision': bool(vision)}
            if model_overrides:
                patch['models'] = model_overrides
            if patch:
                save_config({'providers': {endpoint_id: patch}}, merge_existing=True)
            bound = load_config().get('model') or {}
            if bound.get('provider') in {endpoint_id, f'custom:{endpoint_id}'} and (bound.get('base_url') or '').rstrip('/') != base_url.rstrip('/'):
                save_config({'model': {'base_url': base_url}}, merge_existing=True)


def strata_status(endpoint=None):
    """Reads a running Strata server and registers it with Hermes as a custom endpoint.

    Registration goes through Hermes' custom-endpoint route for every profile
    so all teammates (Avatar, Builder, Research, Orchestrator, etc.) can bind to it
    with accurate context length and vision capability. A stopped server keeps its
    entry so a profile bound to it keeps its route for the next time Strata runs.
    """
    from hermes_cli.web_server_profiles import _config_profile_scope
    from hermes_cli.config import load_config

    def saved(profile):
        with _config_profile_scope(profile):
            entry = (load_config().get('providers') or {}).get('strata') or {}
        return entry.get('base_url') or entry.get('url') or entry.get('api')

    bases = [STRATA_ENDPOINT]
    known = saved('default')
    if isinstance(known, str) and re.fullmatch(r'http://(127\.0\.0\.1|localhost|\[::1\]):\d{1,5}(/v1)?/?', known):
        bases.insert(0, re.sub(r'(/v1)?/?$', '', known))
    if isinstance(endpoint, str) and endpoint.strip():
        candidate = _normalize_local_engine_origin(endpoint.strip())
        bases.insert(0, candidate)
    for base in dict.fromkeys(bases):
        health = _strata_health(base)
        if health is not None:
            break
    else:
        return {'status': 'ok', 'strata': {'state': 'not-installed', 'installUrl': STRATA_INSTALL_URL}}
    family_raw = health.get('family')
    family = STRATA_FAMILIES.get(family_raw, family_raw if isinstance(family_raw, str) else None)
    model = health.get('model') if isinstance(health.get('model'), str) else None
    max_ctx = health.get('max_context') if type(health.get('max_context')) is int and health['max_context'] > 0 else None
    vision = health.get('images') if isinstance(health.get('images'), bool) else None
    meta = _strata_status_meta(base) if not health.get('api_key') else None
    engine_version = meta.get('engine') if isinstance(meta, dict) and isinstance(meta.get('engine'), str) else None
    concurrency = meta.get('concurrency') if isinstance(meta, dict) and isinstance(meta.get('concurrency'), dict) else {}
    parallel = concurrency.get('serving') if type(concurrency.get('serving')) is int and concurrency['serving'] > 0 else None
    qualified_family = bool(family in STRATA_QUALIFIED_FAMILIES)
    result = {
        'state': 'ready' if health.get('loaded') or _strata_loads_on_use(base) else 'starting',
        'endpoint': base,
        'installUrl': STRATA_INSTALL_URL,
        'family': family,
        'qualified': qualified_family,
        **({'model': model} if model else {}),
        **({'contextTokens': max_ctx} if max_ctx else {}),
        **({'vision': vision} if vision is not None else {}),
        **({'engineVersion': engine_version} if engine_version else {}),
        **({'parallel': parallel} if parallel else {}),
    }
    if health.get('api_key'):
        # Avatar has no key for a server the user protected; Hermes cannot reach it either.
        return {'status': 'ok', 'strata': {**result, 'registered': False,
                                           'reason': 'This Strata server asks for an API key. Add it as a custom local engine with your key.'}}
    with _LOCK:
        _sync_endpoint_profiles(
            'strata', 'Strata', base + '/v1', model or 'strata',
            context_tokens=max_ctx, vision=vision,
        )
    return {'status': 'ok', 'strata': {**result, 'registered': True}}


def _normalize_local_engine_origin(raw_url):
    """Validate and normalize a local/LAN OpenAI-compatible engine base URL."""
    from urllib.parse import urlsplit
    import ipaddress
    if not isinstance(raw_url, str) or not 1 <= len(raw_url.strip()) <= 512:
        raise AdapterValidationError('Enter a valid local engine URL (for example http://127.0.0.1:8000)')
    text = raw_url.strip()
    if not re.match(r'^https?://', text, re.I):
        text = 'http://' + text
    try:
        parsed = urlsplit(text)
    except ValueError:
        raise AdapterValidationError('Enter a valid local engine URL') from None
    if parsed.scheme not in {'http', 'https'} or not parsed.hostname:
        raise AdapterValidationError('Local engine URL must use http:// or https://')
    if parsed.username or parsed.password or parsed.query or parsed.fragment:
        raise AdapterValidationError('Do not embed credentials or query parameters in the engine URL')
    host = parsed.hostname.lower()
    if host in {'169.254.169.254', 'metadata.google.internal', 'metadata.goog'}:
        raise AdapterValidationError('Metadata addresses are not allowed as local engines')
    try:
        ip = ipaddress.ip_address(host)
        if ip.is_link_local or ip.is_multicast:
            raise AdapterValidationError('Link-local and multicast addresses are not allowed')
    except ValueError:
        pass
    try:
        port = parsed.port
    except ValueError:
        raise AdapterValidationError('Enter a valid port number') from None
    path = re.sub(r'/v1/?$', '', parsed.path.rstrip('/'))
    netloc = f'[{host}]' if ':' in host else host
    if port is not None:
        netloc = f'{netloc}:{port}'
    return f'{parsed.scheme}://{netloc}{path}'


def _slugify_engine_id(value):
    if not isinstance(value, str):
        return ''
    slug = re.sub(r'[^a-z0-9]+', '-', value.strip().lower()).strip('-')
    return slug[:40]


def _engine_env_var(engine_id):
    return 'ASSISTANT_LOCAL_' + re.sub(r'[^A-Z0-9]+', '_', engine_id.upper()).strip('_') + '_API_KEY'


def _probe_local_engine(origin, *, api_key=None, preset=None):
    """One-shot live probe of any OpenAI-compatible local engine (/health, /v1/models, /props, /api/tags)."""
    health = _http_get_json(origin + '/health', api_key=api_key, timeout=2.0)
    models_resp = _http_get_json(origin + '/v1/models', api_key=api_key, timeout=2.5)
    props = _http_get_json(origin + '/props', api_key=api_key, timeout=1.5)
    ollama_tags = None
    if models_resp is None:
        ollama_tags = _http_get_json(origin + '/api/tags', api_key=api_key, timeout=1.5)

    models = []
    models_meta = {}
    detected_ctx = None
    detected_vision = None
    detected_kind = preset if preset in LOCAL_ENGINE_PRESETS else 'custom'
    engine_version = None
    state = 'stopped'

    if isinstance(health, dict):
        if health.get('service') == 'strata':
            detected_kind = 'strata'
            if type(health.get('max_context')) is int and health['max_context'] > 0:
                detected_ctx = health['max_context']
            if isinstance(health.get('images'), bool):
                detected_vision = health['images']
            if health.get('loaded') is True:
                state = 'ready'
            elif health.get('status') == 'ok':
                state = 'starting'
            status_meta = _strata_status_meta(origin)
            if isinstance(status_meta, dict) and isinstance(status_meta.get('engine'), str):
                engine_version = status_meta['engine']
        elif health.get('status') in {'ok', 'healthy', 'ready'}:
            state = 'ready'

    if isinstance(models_resp, dict) and isinstance(models_resp.get('data'), list):
        state = 'ready'
        for item in models_resp['data']:
            if not isinstance(item, dict):
                continue
            mid = item.get('id')
            if not isinstance(mid, str) or not mid.strip() or len(mid) > 160:
                continue
            mid = mid.strip()
            if mid not in models:
                models.append(mid)
            m_ctx = _extract_model_context(item)
            if m_ctx and (detected_ctx is None or m_ctx > detected_ctx):
                detected_ctx = m_ctx
            m_vis = _extract_model_vision(item)
            if m_vis is not None:
                models_meta[mid] = {'supports_vision': m_vis}
                if m_vis:
                    detected_vision = True
            owner = str(item.get('owned_by') or '').lower()
            if detected_kind == 'custom':
                if owner == 'strata':
                    detected_kind = 'strata'
                elif owner in {'llamacpp', 'llama.cpp'}:
                    detected_kind = 'llamacpp'
                elif owner == 'vllm':
                    detected_kind = 'vllm'
                elif owner == 'sglang':
                    detected_kind = 'sglang'
                elif owner == 'qwengine':
                    detected_kind = 'qwengine'
                elif owner == 'lmstudio':
                    detected_kind = 'lmstudio'
                elif owner == 'library':
                    detected_kind = 'ollama'

    if isinstance(props, dict):
        dgs = props.get('default_generation_settings')
        n_ctx = dgs.get('n_ctx') if isinstance(dgs, dict) else props.get('n_ctx')
        if type(n_ctx) is int and 1024 <= n_ctx <= 4194304:
            detected_ctx = n_ctx
        if detected_kind == 'custom' and 'default_generation_settings' in props:
            detected_kind = 'llamacpp'
        if state == 'stopped':
            state = 'ready'

    if isinstance(ollama_tags, dict) and isinstance(ollama_tags.get('models'), list):
        state = 'ready'
        if detected_kind == 'custom':
            detected_kind = 'ollama'
        for item in ollama_tags['models']:
            if isinstance(item, dict):
                mid = item.get('model') or item.get('name')
                if isinstance(mid, str) and mid.strip() and mid.strip() not in models:
                    models.append(mid.strip())

    return {
        'state': state,
        'kind': detected_kind,
        'endpoint': origin,
        'baseUrl': origin + '/v1',
        'models': models[:64],
        'modelsMeta': models_meta,
        **({'contextTokens': detected_ctx} if detected_ctx else {}),
        **({'supportsVision': detected_vision} if detected_vision is not None else {}),
        **({'engineVersion': engine_version} if engine_version else {}),
        'meetsHermes64k': (detected_ctx >= 65536) if detected_ctx is not None else None,
    }


def local_engine_probe(params):
    """Read-only probe of a user-provided local OpenAI-compatible engine URL."""
    origin = _normalize_local_engine_origin(params.get('baseUrl'))
    api_key = params.get('apiKey') if isinstance(params.get('apiKey'), str) and params['apiKey'].strip() else None
    preset = params.get('preset') if isinstance(params.get('preset'), str) else None
    probe = _probe_local_engine(origin, api_key=api_key, preset=preset)
    probe.pop('modelsMeta', None)
    return {'status': 'ok', 'probe': probe}


def local_engines_list():
    """Return every user-registered plug-and-play local engine with its live probe status."""
    from hermes_cli.config import load_env
    from hermes_cli.web_server_profiles import _config_profile_scope
    with _config_profile_scope('default'):
        env = load_env()
    engines = []
    for item in read_local_engines():
        origin = re.sub(r'/v1/?$', '', str(item['baseUrl']).rstrip('/'))
        key_env = item.get('keyEnv')
        api_key = env.get(key_env) if key_env else None
        probe = _probe_local_engine(origin, api_key=api_key, preset=item.get('kind'))
        live_models = probe['models']
        saved_models = [m for m in (item.get('models') or []) if isinstance(m, str) and m]
        models = live_models or saved_models
        ctx = probe.get('contextTokens') or item.get('contextTokens')
        vision = probe.get('supportsVision') if 'supportsVision' in probe else item.get('supportsVision')
        engines.append({
            'id': item['id'],
            'name': item['name'],
            'kind': probe.get('kind') or item.get('kind') or 'custom',
            'endpoint': origin,
            'baseUrl': origin + '/v1',
            'state': probe['state'],
            'models': models,
            'hasApiKey': bool(key_env),
            **({'contextTokens': ctx} if ctx else {}),
            **({'supportsVision': vision} if vision is not None else {}),
            **({'engineVersion': probe['engineVersion']} if probe.get('engineVersion') else {}),
            'meetsHermes64k': (ctx >= 65536) if type(ctx) is int else None,
        })
    return {'status': 'ok', 'engines': engines}


def local_engine_register(params):
    """Register or update a user-brought local OpenAI-compatible engine with Hermes."""
    from hermes_cli.credential_lifecycle import save_provider_env_credential, remove_provider_env_credential
    from hermes_cli.web_server_profiles import _config_profile_scope

    name = params.get('name')
    if not isinstance(name, str) or not 1 <= len(name.strip()) <= 80:
        raise AdapterValidationError('Enter a name for this local engine')
    name = name.strip()
    origin = _normalize_local_engine_origin(params.get('baseUrl'))
    base_url = origin + '/v1'
    raw_id = params.get('id')
    if raw_id is not None:
        if not isinstance(raw_id, str) or not re.fullmatch(r'[a-z0-9][a-z0-9_-]{0,47}', raw_id):
            raise AdapterValidationError('Engine ID must use lowercase letters, digits, hyphens or underscores')
        engine_id = raw_id
    else:
        slug = _slugify_engine_id(name) or 'custom'
        engine_id = f'local-{slug}' if slug in RESERVED_LOCAL_ENGINE_IDS else slug
    if engine_id in RESERVED_LOCAL_ENGINE_IDS:
        raise AdapterValidationError(f'"{engine_id}" is a built-in provider ID; choose a different engine name or ID')

    preset = params.get('kind') if isinstance(params.get('kind'), str) and params['kind'] in LOCAL_ENGINE_PRESETS else 'custom'
    api_key = params.get('apiKey') if isinstance(params.get('apiKey'), str) and params['apiKey'].strip() else None
    if api_key is not None and len(api_key) > 4096:
        raise AdapterValidationError('API key is too long')
    explicit_ctx = params.get('contextTokens')
    if explicit_ctx is not None and (type(explicit_ctx) is not int or not 4096 <= explicit_ctx <= 4194304):
        raise AdapterValidationError('Context window must be between 4096 and 4194304 tokens')
    explicit_vision = params.get('supportsVision')
    if explicit_vision is not None and type(explicit_vision) is not bool:
        raise AdapterValidationError('Invalid vision flag')
    explicit_model = params.get('defaultModel')
    if explicit_model is not None and (not isinstance(explicit_model, str) or not 1 <= len(explicit_model.strip()) <= 160):
        raise AdapterValidationError('Invalid default model ID')

    probe = _probe_local_engine(origin, api_key=api_key, preset=preset)
    models = list(probe['models'])
    if explicit_model and explicit_model.strip() not in models:
        models.insert(0, explicit_model.strip())
    default_model = (explicit_model.strip() if explicit_model else None) or (models[0] if models else engine_id)
    context_tokens = explicit_ctx or probe.get('contextTokens')
    supports_vision = explicit_vision if explicit_vision is not None else probe.get('supportsVision')
    kind = preset if preset != 'custom' else probe.get('kind', 'custom')

    with _LOCK:
        existing = read_local_engines()
        prev = next((item for item in existing if item['id'] == engine_id), None)
        key_env = prev.get('keyEnv') if prev else None
        if api_key is not None:
            key_env = _engine_env_var(engine_id)
            for profile in all_existing_profiles():
                with _config_profile_scope(profile):
                    save_provider_env_credential(key_env, api_key)
                    path = (root_home() if profile == 'default' else root_home() / 'profiles' / profile) / '.env'
                    if path.exists():
                        path.chmod(0o600)
        elif params.get('clearApiKey') is True and key_env:
            for profile in all_existing_profiles():
                with _config_profile_scope(profile):
                    remove_provider_env_credential(key_env)
            key_env = None

        _sync_endpoint_profiles(
            engine_id, name, base_url, default_model,
            context_tokens=context_tokens,
            vision=supports_vision,
            api_key='no-key-required',
            key_env=key_env,
            models_meta=probe.get('modelsMeta') or None,
        )
        record = {
            'id': engine_id,
            'name': name,
            'kind': kind,
            'baseUrl': base_url,
            'models': models[:64],
            **({'contextTokens': context_tokens} if context_tokens else {}),
            **({'supportsVision': supports_vision} if supports_vision is not None else {}),
            **({'keyEnv': key_env} if key_env else {}),
        }
        updated = [item for item in existing if item['id'] != engine_id]
        updated.append(record)
        write_local_engines(updated)
    return {
        'status': 'ok',
        'engine': {
            **{k: v for k, v in record.items() if k != 'keyEnv'},
            'endpoint': origin,
            'state': probe['state'],
            'hasApiKey': bool(key_env),
            'meetsHermes64k': (context_tokens >= 65536) if type(context_tokens) is int else None,
        },
        'engines': local_engines_list()['engines'],
    }


def local_engine_remove(engine_id):
    """Unregister a user-added plug-and-play local engine and remove its Hermes custom endpoint."""
    from hermes_cli.credential_lifecycle import remove_provider_env_credential
    from hermes_cli.web_server_profiles import _config_profile_scope
    from hermes_cli.web_routers.config_env import delete_custom_endpoint

    if not isinstance(engine_id, str) or not re.fullmatch(r'[a-z0-9][a-z0-9_-]{0,47}', engine_id):
        raise AdapterValidationError('Choose a local engine to remove')
    if engine_id in RESERVED_LOCAL_ENGINE_IDS:
        raise AdapterValidationError('Built-in engines cannot be removed here')
    configured_refs = [
        ref
        for entry in configured_profiles().values()
        for ref in (
            entry.get('model'),
            *entry.get('fallbacks', []),
            (entry.get('planning') or {}).get('override'),
            *(entry.get('planning') or {}).get('fallbacks', []),
            (entry.get('vision') or {}).get('override'),
            *(entry.get('vision') or {}).get('fallbacks', []),
        )
        if isinstance(ref, dict)
    ]
    if any(ref.get('connectionId') == engine_id or ref.get('provider') == engine_id for ref in configured_refs) \
            or hermes_profiles_using_custom_endpoint(engine_id):
        raise AdapterValidationError('A profile still uses this local engine. Switch its model first.')
    with _LOCK:
        existing = read_local_engines()
        target = next((item for item in existing if item['id'] == engine_id), None)
        if target is None:
            raise AdapterValidationError('That local engine is not registered')
        key_env = target.get('keyEnv')
        for profile in all_existing_profiles():
            with _config_profile_scope(profile):
                with contextlib.suppress(Exception):
                    delete_custom_endpoint(engine_id, profile=profile)
                if key_env:
                    with contextlib.suppress(Exception):
                        remove_provider_env_credential(key_env)
        write_local_engines([item for item in existing if item['id'] != engine_id])
    return {'status': 'ok', 'engines': local_engines_list()['engines']}


def local_engine_test(params):
    """Smoke-test a registered local engine (or Strata) through Hermes' real LLM client."""
    engine_id = params.get('engineId')
    model = params.get('model')
    if not isinstance(engine_id, str) or not re.fullmatch(r'[a-z0-9][a-z0-9_-]{0,47}', engine_id):
        raise AdapterValidationError('Choose a local engine to test')
    if engine_id != 'strata' and engine_id not in registered_local_engine_ids():
        raise AdapterValidationError('Register this local engine before testing it')
    if not isinstance(model, str) or not 1 <= len(model.strip()) <= 160:
        raise AdapterValidationError('Choose a model served by this local engine')
    result = probe_model_inference('default', engine_id, model.strip(), 'workers')
    return {'status': 'ok', 'engineId': engine_id, 'model': model.strip(), **result}


AVATAR_LLAMA_ID = 'avatar-llama'


def avatar_llama_register(base_url, model, context_tokens, vision):
    """Registers Avatar's own llama.cpp server with Hermes as a custom endpoint.

    The window it serves goes in as the endpoint's context length, so Hermes
    budgets and compacts against what the server holds. Whether it serves a
    vision projector goes in as the model's ``supports_vision``, so Hermes sends
    images to it or, without one, describes them with its auxiliary vision model
    instead of guessing. Profiles already pointing at the same server, model,
    window and vision are left alone.
    """
    from hermes_cli.web_server_profiles import _config_profile_scope
    from hermes_cli.config import load_config
    from hermes_cli.web_models import CustomEndpointUpdate
    from hermes_cli.web_routers.config_env import upsert_custom_endpoint

    if not (isinstance(base_url, str) and re.fullmatch(r'http://127\.0\.0\.1:\d{1,5}/v1', base_url)):
        raise AdapterValidationError('Avatar llama.cpp serves on this computer only')
    if not (isinstance(model, str) and re.fullmatch(r'[A-Za-z0-9._-]{1,120}', model)):
        raise AdapterValidationError('Invalid model name')
    if type(context_tokens) is not int or not 4096 <= context_tokens <= 4194304:
        raise AdapterValidationError('Invalid context window')
    if type(vision) is not bool:
        raise AdapterValidationError('Invalid vision flag')

    def current(profile):
        with _config_profile_scope(profile):
            entry = (load_config().get('providers') or {}).get(AVATAR_LLAMA_ID) or {}
        return (entry.get('base_url') or entry.get('url') or entry.get('api'), entry.get('model') or entry.get('default'),
                entry.get('context_length'))

    def declared_vision(profile):
        with _config_profile_scope(profile):
            entry = (load_config().get('providers') or {}).get(AVATAR_LLAMA_ID) or {}
        return ((entry.get('models') or {}).get(model) or {}).get('supports_vision')

    from hermes_cli.config import save_config
    with _LOCK:
        for profile in scoped_profiles():
            if current(profile) != (base_url, model, context_tokens):
                upsert_custom_endpoint(CustomEndpointUpdate(id=AVATAR_LLAMA_ID, name='Avatar llama.cpp', base_url=base_url,
                    model=model, api_key='no-key-required', api_mode='chat_completions', context_length=context_tokens,
                    discover_models=True, make_default=False), profile=profile)
            if declared_vision(profile) is not vision:
                with _config_profile_scope(profile):
                    save_config({'providers': {AVATAR_LLAMA_ID: {'models': {model: {'supports_vision': vision}}}}}, merge_existing=True)
            with _config_profile_scope(profile):
                bound = load_config().get('model') or {}
                # Hermes copies the endpoint's URL into a profile bound to it; a relaunch may serve on another port.
                if bound.get('provider') == AVATAR_LLAMA_ID and bound.get('base_url') != base_url:
                    save_config({'model': {'base_url': base_url}}, merge_existing=True)
    return {'status': 'ok', 'registered': True}


def refresh_cloudflare_catalog():
    """Translate Cloudflare's catalog into Hermes' native discovered model list.

    Its inference endpoint is OpenAI-compatible but its catalog is not /v1/models.
    Hermes retains credential scope, HTTP handling, provider config and caching.
    A failed refresh leaves the last complete native catalog available.
    """
    from hermes_cli.config import load_config, load_env, save_config
    from hermes_cli.models import _get_json
    from hermes_cli.web_server_profiles import _config_profile_scope
    provider, _, _, env_var = CONNECTIONS['cloudflare']
    with _LOCK, _config_profile_scope('default'):
        entry = (load_config().get('providers') or {}).get(provider) or {}
        key = load_env().get(env_var)
        base = str(entry.get('base_url') or '').rstrip('/')
        if not key or entry.get('discover_models') is False or not re.fullmatch(
                r'https://api\.cloudflare\.com/client/v4/accounts/[a-fA-F0-9]{32}/ai/v1', base):
            return
        models = []
        try:
            for page in range(1, 11):
                payload = _get_json(base.removesuffix('/v1') + f'/models/search?task=Text%20Generation&per_page=100&page={page}',
                                    timeout=5, headers={'Authorization': 'Bearer ' + key})
                if payload.get('success') is not True or not isinstance(payload.get('result'), list):
                    return
                rows = payload['result']
                for row in rows:
                    name = row.get('name')
                    if (row.get('task') or {}).get('name') == 'Text Generation' and isinstance(name, str) and name and name not in models:
                        models.append(name)
                pages = (payload.get('result_info') or {}).get('total_pages')
                if not rows or (isinstance(pages, int) and page >= pages) or (pages is None and len(rows) < 100):
                    break
            else:
                return  # Never replace a good catalog with a truncated one.
        except Exception:
            return  # Native inventory still exposes the last saved models / exact IDs.
        if not models:
            return
        for profile in scoped_profiles():
            with _config_profile_scope(profile):
                current = (load_config().get('providers') or {}).get(provider) or {}
                if current.get('base_url') != base or current.get('discover_models') is False:
                    continue
                save_config({'providers': {provider: {'models': models, 'models_discovered': True}}}, merge_existing=True)


def gemini_models(key):
    """Gemini chat models this key may use. A key Google refuses raises before anything is saved."""
    from hermes_cli.models import _get_json
    try:
        payload = _get_json(GEMINI_BASE_URL + '/models', timeout=8, headers={'Authorization': 'Bearer ' + key})
    except Exception as error:
        status = getattr(error, 'code', None) or getattr(getattr(error, 'response', None), 'status_code', None)
        if status in (400, 401, 403):
            raise AdapterValidationError('Google did not accept this key. Check it and try again') from None
        return []
    names = [str(row.get('id') or '').removeprefix('models/') for row in payload.get('data') or [] if isinstance(row, dict)]
    return [name for name in dict.fromkeys(names) if name.startswith('gemini-') and not _NOT_A_GEMINI_CHAT_MODEL.search(name)]


def refresh_gemini_catalog():
    """Update the saved Gemini models; a failed read keeps the last list."""
    from hermes_cli.config import load_config, load_env, save_config
    from hermes_cli.web_server_profiles import _config_profile_scope
    provider, _, _, env_var = CONNECTIONS['gemini']
    with _LOCK:
        with _config_profile_scope('default'):
            key = load_env().get(env_var)
        models = []
        if key:
            with contextlib.suppress(AdapterValidationError):
                models = gemini_models(key)
        if not models:
            return
        for profile in scoped_profiles():
            with _config_profile_scope(profile):
                if (load_config().get('providers') or {}).get(provider):
                    save_config({'providers': {provider: {'models': models, 'models_discovered': True}}}, merge_existing=True)


def _auth_error_fields(status):
    """Nonsecret recovery hints from Hermes auth status or last_auth_error."""
    if not isinstance(status, dict):
        return False, None, None
    code = status.get('error_code') or status.get('code')
    message = status.get('error') or status.get('message')
    if isinstance(message, str):
        message = message.strip() or None
    else:
        message = None
    if isinstance(code, str):
        code = code.strip() or None
    else:
        code = None
    relogin = bool(status.get('relogin_required'))
    if not relogin and isinstance(code, str) and code in {'invalid_grant', 'nous_auth_missing_access_token', 'nous_auth_missing'}:
        relogin = True
    if not relogin and isinstance(message, str) and re.search(r'invalid refresh|not logged into|no access token|sign in again|re-?login', message, re.I):
        relogin = True
    return relogin, message, code


def connection_health(label, auth, status):
    """Project signed-in / expired / not-configured without resolving a live model."""
    if auth == 'local':
        return True, 'signed_in', None, None
    logged_in = bool(status.get('logged_in') or status.get('configured'))
    relogin, message, code = _auth_error_fields(status)
    if relogin or (not logged_in and code == 'invalid_grant'):
        reason = f'{label} sign-in expired'
        if message and 'invalid refresh' in message.lower():
            reason = f'{label} sign-in expired'
        return False, 'expired', f'{reason} — Sign in again', 'Sign in again'
    if logged_in:
        return True, 'signed_in', None, None
    if auth == 'oauth':
        return False, 'not_configured', f'{label} is not signed in — Sign in to continue', 'Sign in'
    return False, 'not_configured', f'{label} is not configured — Add credentials or choose another model', 'Choose another model'


def provider_recovery(configuration, connections):
    """Assignments that cannot run until the person signs in or picks another model."""
    owners = {item['id']: item for item in connections}
    recovery = []
    for purpose, ref in (configuration.get('assignments') or {}).items():
        if not isinstance(ref, dict):
            continue
        owner = owners.get(ref.get('connectionId'))
        if not owner or owner.get('health') not in {'expired', 'not_configured', 'disconnected'}:
            continue
        recovery.append({
            'purpose': purpose, 'connectionId': owner['id'], 'provider': owner['provider'], 'name': owner['name'],
            'health': owner['health'], 'reason': owner.get('reason'), 'nextAction': owner.get('nextAction'),
        })
    return recovery


def provider_error_reason(error):
    """Describe a provider failure without relaying raw exception text, headers or tokens."""
    status = getattr(error, 'status_code', None)
    name = type(error).__name__
    detail = getattr(error, 'detail', None)
    if name == 'HTTPException' and isinstance(detail, str) and detail.strip():
        # Hermes-authored validation text (not a provider payload); bound its size.
        return detail.strip()[:240]
    if status == 404:
        return 'The provider does not recognize this model ID (HTTP 404). The model list may be out of date: choose Refresh models, then pick another model.'
    if status in (401, 403):
        return 'The provider rejected the sign-in or API key (HTTP %s). Sign in again, then retry.' % status
    if isinstance(status, int) and status >= 500:
        return 'The model provider returned a server error (HTTP %s). Try again shortly or choose another model.' % status
    if isinstance(status, int) and 400 <= status < 500:
        return 'The model provider rejected this model or request (HTTP %s). Choose another model.' % status
    if isinstance(error, (TimeoutError, ConnectionError)) or name in ('APIConnectionError', 'APITimeoutError', 'ConnectError', 'ReadTimeout', 'ConnectTimeout'):
        return 'The model provider could not be reached. Check your network connection, then try again.'
    return None


def auth_error_result(error):
    """Map Hermes AuthError to an actionable management result; never relay tokens."""
    provider = getattr(error, 'provider', '') or ''
    label = next((entry[1] for entry in CONNECTIONS.values() if entry[0] == provider), None)
    if not label:
        label = 'Model provider' if not provider or provider == 'custom' else provider
    connection = next((key for key, entry in CONNECTIONS.items() if entry[0] == provider), None)
    relogin, message, code = _auth_error_fields({
        'relogin_required': getattr(error, 'relogin_required', False),
        'error': str(error), 'error_code': getattr(error, 'code', None),
    })
    if relogin or code == 'invalid_grant':
        reason = f'{label} sign-in expired — Sign in again'
        action = 'Sign in again'
        health = 'expired'
    elif provider == 'custom' or 'without credentials' in str(error).lower():
        reason = f'{label} has no credentials — Choose another model'
        action = 'Choose another model'
        health = 'not_configured'
    else:
        reason = f'{label} is unavailable — Choose another model or sign in'
        action = 'Choose another model'
        health = 'not_configured'
    return {'status': 'unavailable', 'reason': reason, 'nextAction': action, 'connectionId': connection,
            'providerHealth': health, **({'detail': message} if message and message.lower() not in reason.lower() else {})}


def connection_status(refresh=False):
    from hermes_cli.auth import get_auth_status
    from hermes_cli.inventory import build_model_options_payload, load_picker_context
    from hermes_cli.web_server_profiles import _config_profile_scope
    from hermes_cli.config import load_env
    if refresh:
        refresh_cloudflare_catalog()
        refresh_gemini_catalog()
    with _config_profile_scope('default'):
        from dataclasses import replace
        context = load_picker_context()
        for connection in ONLINE_ENDPOINT_CONNECTIONS:
            provider = CONNECTIONS[connection][0]
            entry = context.user_providers.get(provider)
            if isinstance(entry, dict):
                # This endpoint's native saved catalog was discovered through its
                # account API. Generic /v1/models probing (including a cached one-
                # model response) must not replace it in the picker snapshot.
                context = replace(context, user_providers={**context.user_providers,
                                  provider: {**entry, 'discover_models': False}})
        payload = build_model_options_payload(context, explicit_only=True, include_unconfigured=True, refresh=refresh)
        rows = payload.get('providers', [])
        results = []
        for key, (provider, label, auth, env_var) in CONNECTIONS.items():
            if key == 'llamacpp':
                local_runtime = sys.modules.get('hermes_local_runtime')
                if local_runtime is None or not local_runtime.qualified():
                    continue
                from hermes_cli.local_runtime.bootstrap import staged_model_ids
                with contextlib.suppress(AdapterValidationError):
                    staged = staged_model_ids()
                    # Hermes never boots an empty runtime, and resolving its endpoint waits
                    # 8 s for that boot, stalling Hermes' web server on every status read.
                    running = bool(staged) and local_runtime.managed_endpoint() is not None
                    ready = running or bool(staged)
                    results.append({'id': key, 'provider': provider, 'name': label, 'authentication': auth,
                                    'configured': ready, 'health': 'configured' if ready else 'disconnected',
                                    'models': staged,
                                    **({} if ready else {'reason': 'Download a model from Models'})})
                continue
            if key == AVATAR_LLAMA_ID:
                # Avatar's engine registers the model it serves; the endpoint stays
                # listed while the server restarts so a route bound to it survives.
                from hermes_cli.config import load_config
                entry = (load_config().get('providers') or {}).get(AVATAR_LLAMA_ID) or {}
                model = entry.get('model') or entry.get('default')
                if isinstance(model, str) and model:
                    results.append({'id': key, 'provider': provider, 'name': label, 'authentication': auth,
                                    'configured': True, 'health': 'configured', 'models': [model]})
                continue
            if auth == 'oauth':
                from hermes_cli.web_routers.oauth import _resolve_provider_status
                status = dict(_resolve_provider_status(provider, None) or {})
                # OAuth card projection omits quarantine / relogin hints; merge the
                # nonsecret auth-store fields so expired Nous logins stay actionable.
                try:
                    detailed = get_auth_status(provider)
                except Exception:
                    detailed = {}
                if isinstance(detailed, dict):
                    for field in ('relogin_required', 'error', 'error_code', 'logged_in', 'configured'):
                        if field in detailed and detailed[field] is not None:
                            status[field] = detailed[field]
            else:
                status = get_auth_status(provider) if key not in ONLINE_ENDPOINT_CONNECTIONS else {'configured': bool(load_env().get(env_var))}
            configured, health, reason, next_action = connection_health(label, auth, status if isinstance(status, dict) else {})
            row = next((row for row in rows if row.get('id', row.get('provider', row.get('slug'))) == provider), {})
            models = [item if isinstance(item, str) else item.get('id', item.get('model', '')) for item in row.get('models', [])]
            entry = {'id': key, 'provider': provider, 'name': label, 'authentication': auth, 'configured': configured,
                     'health': health, 'models': [model for model in models if model]}
            if reason:
                entry['reason'] = reason
            if next_action:
                entry['nextAction'] = next_action
            results.append(entry)
        known_providers = {spec[0] for spec in CONNECTIONS.values()}
        local_custom_ids = {'strata', *registered_local_engine_ids()}
        emitted = {item['id'] for item in results}
        for row in rows:
            slug = row.get('slug')
            if (not isinstance(slug, str) or not re.fullmatch(r'[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,159}', slug)
                    or slug in known_providers or slug in CONNECTIONS or row.get('authenticated') is not True):
                continue
            models = [item if isinstance(item, str) else item.get('id', item.get('model', '')) for item in row.get('models', [])]
            is_local = row.get('auth_type') == 'local' or slug in local_custom_ids
            results.append({'id': slug, 'provider': slug, 'name': row.get('name') or row.get('label') or slug,
                            'authentication': 'local' if is_local else 'native',
                            'configured': True, 'health': 'configured', 'models': [model for model in models if model]})
            emitted.add(slug)
        # Ensure registered plug-and-play local engines and Strata remain visible as
        # local connections even if Hermes' discovery cache has not polled them yet.
        from hermes_cli.config import load_config
        providers_cfg = load_config().get('providers') or {}
        if 'strata' not in emitted and isinstance(providers_cfg.get('strata'), dict):
            s_entry = providers_cfg['strata']
            s_models = [m for m in ([s_entry.get('model') or s_entry.get('default'), *(s_entry.get('models') or {}).keys()]
                                    if isinstance(s_entry.get('models'), dict) else [s_entry.get('model') or s_entry.get('default')])
                        if isinstance(m, str) and m]
            if s_models:
                results.append({'id': 'strata', 'provider': 'strata', 'name': s_entry.get('name') or 'Strata',
                                'authentication': 'local', 'configured': True, 'health': 'configured',
                                'models': list(dict.fromkeys(s_models))})
                emitted.add('strata')
        for item in read_local_engines():
            eid = item['id']
            if eid in emitted:
                continue
            p_entry = providers_cfg.get(eid) if isinstance(providers_cfg.get(eid), dict) else {}
            models = [m for m in (item.get('models') or []) if isinstance(m, str) and m]
            fallback = p_entry.get('model') or p_entry.get('default')
            if isinstance(fallback, str) and fallback and fallback not in models:
                models.append(fallback)
            results.append({'id': eid, 'provider': eid, 'name': item['name'],
                            'authentication': 'local', 'configured': True, 'health': 'configured',
                            'models': list(dict.fromkeys(models))})
        return results


def connected_profile_credentials(profile, refs):
    # Copy only the selected host connection into the native profile scope.
    if profile == 'default':
        return
    from hermes_cli.web_server_profiles import _config_profile_scope
    from hermes_cli.config import load_env, load_config, save_config, read_user_config_raw, _preserve_env_ref_templates
    from hermes_cli.credential_lifecycle import save_provider_env_credential
    from hermes_cli.providers import get_provider
    with _config_profile_scope('default'):
        environment = load_env()
        config = _preserve_env_ref_templates(load_config(), read_user_config_raw())
    with _config_profile_scope(profile):
        for ref in refs:
            provider = ref['provider']
            spec = CONNECTIONS.get(ref['connectionId'])
            native = get_provider(provider, allow_network=False)
            keys = set(native.api_key_env_vars if native else ())
            if spec and spec[3]:
                keys.add(spec[3])
            if ref['connectionId'] == 'cloudflare':
                keys.add('ASSISTANT_CLOUDFLARE_GATEWAY_TOKEN')
            for field in ('providers', 'custom_providers'):
                providers = config.get(field) or {}
                if isinstance(providers, dict) and provider in providers:
                    entry = providers[provider]
                    if isinstance(entry, dict) and entry.get('key_env'):
                        keys.add(entry['key_env'])
                    save_config({field: {provider: entry}}, merge_existing=True)
            for key in keys:
                if environment.get(key):
                    save_provider_env_credential(key, environment[key])


def provision_companion_connection():
    entry = configured_profiles().get('assistant-companion')
    if entry is None:
        entry = migrate_assignments(read_legacy_configuration())['profiles']['assistant-companion']
    asyncio.run(apply_profile_models('assistant-companion', entry))


def profiles_using_connection(connection_id):
    profiles = scoped_profiles()
    from hermes_cli.profiles import profile_exists
    for profile, entry in configured_profiles().items():
        if profile in profiles or not profile_exists(profile):
            continue
        refs = [entry['model'], *entry.get('fallbacks', [])]
        for slot in ('planning', 'vision'):
            auxiliary = entry.get(slot, {})
            refs.extend([auxiliary.get('override'), *auxiliary.get('fallbacks', [])])
        if any(ref and ref['connectionId'] == connection_id for ref in refs):
            profiles.append(profile)
    return profiles


def hermes_profiles_using_custom_endpoint(connection_id):
    """Hermes profiles whose active model still names this custom provider."""
    from hermes_cli.web_server_profiles import _config_profile_scope
    from hermes_cli.config import load_config
    hits = []
    for profile in all_existing_profiles():
        with contextlib.suppress(Exception):
            with _config_profile_scope(profile):
                model = load_config().get('model') or {}
            provider = model.get('provider') if isinstance(model, dict) else None
            if provider in {connection_id, f'custom:{connection_id}'}:
                hits.append(profile)
    return hits


def delete_unmanaged_custom_connection(connection_id):
    """Remove a custom Hermes endpoint Avatar did not register.

    Agents sometimes write peer-device tunnels (Edge0, SSH forwards) straight
    into Hermes. Those never enter the shared providers stream, so every
    desktop must delete them when the account's desired set is applied.
    """
    if managed_custom_endpoint(connection_id):
        raise AdapterValidationError('That local endpoint is managed by Avatar')
    if not re.fullmatch(r'[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,159}', connection_id or ''):
        raise AdapterValidationError('Choose a custom endpoint to remove')
    if profiles_using_connection(connection_id) or hermes_profiles_using_custom_endpoint(connection_id):
        raise AdapterValidationError('A profile still uses that custom endpoint')
    from hermes_cli.web_server_profiles import _config_profile_scope
    from hermes_cli.web_routers.config_env import delete_custom_endpoint
    with _LOCK:
        for profile in all_existing_profiles():
            with _config_profile_scope(profile):
                with contextlib.suppress(Exception):
                    delete_custom_endpoint(connection_id, profile=profile)


def save_connection(params, remove=False):
    from hermes_cli.credential_lifecycle import save_provider_env_credential, remove_provider_env_credential
    from hermes_cli.web_server_profiles import _config_profile_scope
    from hermes_cli.config import save_config
    from hermes_cli.web_models import CustomEndpointUpdate
    from hermes_cli.web_routers.config_env import upsert_custom_endpoint, delete_custom_endpoint
    key = params.get('connectionId'); spec = CONNECTIONS.get(key)
    if not spec or spec[2] != 'api_key':
        raise AdapterValidationError('Choose an API key connection')
    if not remove and (not isinstance(params.get('apiKey'), str) or not 1 <= len(params['apiKey']) <= 16384):
        raise AdapterValidationError('Enter a provider API key')
    if key == 'cloudflare' and not remove and not re.fullmatch(r'[a-fA-F0-9]{32}', params.get('accountId', '')):
        raise AdapterValidationError('Enter the Cloudflare account ID')
    if key == 'cloudflare' and params.get('gatewayId') and not re.fullmatch(r'[A-Za-z0-9_-]{1,128}', params['gatewayId']):
        raise AdapterValidationError('Invalid Cloudflare gateway ID')
    catalog = gemini_models(params['apiKey']) if key == 'gemini' and not remove else []
    with _LOCK:
        for profile in profiles_using_connection(key):
            with _config_profile_scope(profile):
                if remove:
                    remove_provider_env_credential(spec[3])
                    if key == 'cloudflare':
                        for env in ('ASSISTANT_CLOUDFLARE_GATEWAY_TOKEN',):
                            remove_provider_env_credential(env)
                    if key in ONLINE_ENDPOINT_CONNECTIONS:
                        with contextlib.suppress(Exception):
                            delete_custom_endpoint(spec[0], profile=profile)
                else:
                    save_provider_env_credential(spec[3], params['apiKey'])
                    if key == 'gemini':
                        upsert_custom_endpoint(CustomEndpointUpdate(id=spec[0], name=spec[1], base_url=GEMINI_BASE_URL,
                            model=GEMINI_DEFAULT_MODEL, api_mode='chat_completions', discover_models=True, make_default=False), profile=profile)
                        save_config({'providers': {spec[0]: {'key_env': spec[3], 'models': catalog or [GEMINI_DEFAULT_MODEL],
                                                             'models_discovered': bool(catalog)}}}, merge_existing=True)
                    if key == 'cloudflare':
                        # Named, account-scoped current Workers AI compatible endpoint.
                        upsert_custom_endpoint(CustomEndpointUpdate(id=spec[0], name='Cloudflare Workers AI',
                            base_url='https://api.cloudflare.com/client/v4/accounts/' + params['accountId'] + '/ai/v1',
                            model='@cf/meta/llama-3.1-8b-instruct', api_mode='chat_completions', discover_models=True, make_default=False), profile=profile)
                        headers = {}
                        if params.get('gatewayId'):
                            if not re.fullmatch(r'[A-Za-z0-9_-]{1,128}', params['gatewayId']):
                                raise AdapterValidationError('Invalid Cloudflare gateway ID')
                            headers['cf-aig-gateway-id'] = params['gatewayId']
                        if params.get('gatewayToken'):
                            save_provider_env_credential('ASSISTANT_CLOUDFLARE_GATEWAY_TOKEN', params['gatewayToken'])
                            headers['cf-aig-authorization'] = 'Bearer ${ASSISTANT_CLOUDFLARE_GATEWAY_TOKEN}'
                        save_config({'providers': {spec[0]: {'key_env': spec[3], 'extra_headers': headers}}}, merge_existing=True)
                # Hermes writes protected credentials; enforce file modes on this host too.
                for name in ('.env', 'auth.json'):
                    path = (root_home() if profile == 'default' else root_home() / 'profiles' / profile) / name
                    if path.exists():
                        path.chmod(0o600)


def rollback_configuration_transaction():
    """Recover a partial native settings mutation; never recreate histories."""
    from utils import atomic_write_bytes
    journal = root_home() / 'runtime' / 'assistant-models-transaction.json'
    if not journal.exists():
        return
    snapshot = json.loads(journal.read_text(encoding='utf-8'))
    allowed = {'config.yaml', 'SOUL.md', 'profiles/assistant-companion/SOUL.md', 'runtime/assistant-team.json', *(f'profiles/{profile}/config.yaml' for profile in PROFILES[1:])}
    allowed.update({'runtime/assistant-profile-models.json', 'runtime/assistant-profile-models-before.json'})
    if any(path not in allowed and not re.fullmatch(r'profiles/[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}/(?:config\.yaml|\.env)', path)
           for path in snapshot):
        raise AdapterValidationError('Invalid model configuration recovery record')
    for relative, text in snapshot.items():
        path = root_home() / relative
        if path.is_symlink() or path.parent.is_symlink():
            raise AdapterValidationError('Linked profile files cannot be restored automatically')
        if text is None:
            path.unlink(missing_ok=True)
        else:
            atomic_write_bytes(path, text.encode('utf-8'), mode=0o600, fsync_dir=True)
    journal.unlink()


def begin_configuration_transaction(*, profiles=None):
    from utils import atomic_json_write
    paths = ['runtime/assistant-team.json', 'config.yaml', *(f'profiles/{profile}/config.yaml' for profile in scoped_profiles() if profile != 'default')]
    if profiles is not None:
        paths += ['runtime/assistant-profile-models.json', 'runtime/assistant-profile-models-before.json',
                  *(f'profiles/{profile}/{name}' for profile in profiles if profile != 'default' for name in ('config.yaml', '.env'))]
    snapshot = {}
    for relative in paths:
        path = root_home() / relative
        if path.is_symlink() or path.parent.is_symlink():
            raise AdapterValidationError('Manage linked profile files in Hermes directly')
        if path.exists():
            with path.open('r', encoding='utf-8', newline='') as source:
                snapshot[relative] = source.read()
        else:
            snapshot[relative] = None
    atomic_json_write(root_home() / 'runtime' / 'assistant-models-transaction.json', snapshot, mode=0o600, fsync_dir=True)
    return snapshot


PROFILE_TEMPLATES = {
    'general': ('General', 'General-purpose assistance and practical tasks.', ''),
    'research': ('Research', 'Find primary sources, compare evidence, and produce concise cited research reports.',
                 'For research, prefer primary sources, verify dates and claims, distinguish evidence from inference, '
                 'and save substantial findings as a cited Markdown report. Give the user a brief summary and report link.'),
    'vision': ('Vision', 'Analyze images, screenshots, and visual evidence.',
               'Use the selected multimodal model to inspect images. Identify visible evidence and state limitations.'),
    'coding': ('Coding', 'Read and modify code, diagnose bugs, and verify changes with focused checks.',
               'For coding, inspect the project instructions and existing implementation first. Make the smallest useful '
               'change, preserve unrelated work, and verify observable behavior with focused checks. Explain limitations honestly.'),
}


def editable_profile_id(value):
    if not isinstance(value, str) or not re.fullmatch(r'[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}', value):
        raise AdapterValidationError('Use a profile ID of 1–64 letters, numbers, underscores or hyphens')
    from hermes_cli.profiles import normalize_profile_name, validate_profile_name
    normalized = normalize_profile_name(value)
    from hermes_companion import RETIRED_PROFILES
    replaced = next((successor for retired, successor, _ in RETIRED_PROFILES if retired == normalized), None)
    if replaced:
        raise AdapterValidationError(f'This profile ID is retired; Avatar uses {replaced}')
    try:
        validate_profile_name(normalized)
    except ValueError:
        raise AdapterValidationError('Choose a different profile ID; this one is reserved or invalid') from None
    return normalized


def profile_projection(info):
    # An allowlist, not a native profile/config dump. Never expose paths or keys.
    ref = profile_reference(info.name, info.provider, info.model)
    return {'profileId': info.name, 'displayName': info.display_name or info.bot_title or
            ('General' if info.name == 'default' else 'Avatar' if info.name == 'assistant-companion' else info.name),
            'description': info.description or '', 'model': ref['model'] if ref else info.model, 'provider': ref['provider'] if ref else info.provider,
            'protected': info.name in PROFILES, 'gatewayRunning': bool(info.gateway_running)}


async def editable_profiles():
    from hermes_cli.profiles import list_profiles
    rows = await asyncio.to_thread(list_profiles, lazy_skill_count=True)
    if len(rows) > 128:
        raise AdapterValidationError('Manage this many profiles in Hermes directly')
    # Profile rows do not carry sign-in health. Reuse the same connection
    # projection as status so an expired Nous login stays visible in the list.
    health_by_provider = {item.get('provider'): item.get('health') for item in connection_status()}
    projected = []
    from hermes_companion import RETIRED_PROFILES
    retired = {profile for profile, _, _ in RETIRED_PROFILES}
    for row in rows:
        item = profile_projection(row)
        if item.get('profileId') in retired:
            continue
        health = health_by_provider.get(item.get('provider'))
        if health:
            item['providerHealth'] = health
        projected.append(item)
    return projected


async def editable_profile_snapshot(profile_id):
    from hermes_cli.web_routers.profiles import get_profile_soul
    summary = next((row for row in await editable_profiles() if row['profileId'] == profile_id), None)
    if summary is None:
        raise AdapterValidationError('This Hermes profile no longer exists. Refresh the list')
    soul = await get_profile_soul(profile_id)
    content = soul['content']
    if len(content.encode('utf-8')) > 60 * 1024:
        raise AdapterValidationError('These instructions are too large to edit here; use Hermes directly')
    # Running/stopped is not an editable property and must not invalidate drafts.
    entry = configured_profiles().get(profile_id)
    stable = {key: value for key, value in summary.items() if key != 'gatewayRunning'}
    revision = 'sha256:' + hashlib.sha256(json.dumps([stable, soul, entry], sort_keys=True).encode()).hexdigest()
    return dict(summary, instructions=content, revision=revision)


def _ensure_bot_mode_meta(home: Path, title: str) -> None:
    """Keep profile.yaml opted into native Hermes Bot Mode so the live teammate roster stays active."""
    from utils import atomic_yaml_write, fast_safe_load
    meta_path = home / 'profile.yaml'
    if meta_path.is_symlink():
        return
    meta = (fast_safe_load(meta_path.read_text(encoding='utf-8')) or {}) if meta_path.exists() else {}
    if not isinstance(meta, dict):
        return
    clean_title = (title or home.name).strip() or home.name
    if meta.get('ui_meta', {}).get('hermes-bots', {}).get('title') == clean_title:
        return
    meta.setdefault('ui_meta', {})['hermes-bots'] = {'title': clean_title}
    atomic_yaml_write(meta_path, meta, sort_keys=False)


def _enable_bot_mode(profile_id: str) -> None:
    """Enable Hermes' native Bot Mode for a materialized teammate."""
    from hermes_cli.web_server_profiles import _config_profile_scope
    from hermes_cli.config import save_config
    with _config_profile_scope(profile_id):
        save_config({'agent': {'bot_mode_protocol': True}}, merge_existing=True)


async def manage_profiles(params, busy):
    """Thin, source-qualified projection of Hermes' own profile operations.

    No profile catalog, memory engine, agent routing, or scheduler is stored here.
    The main conversation and admitted tasks retain their existing role bindings.
    """
    from hermes_companion import HERMES_RELEASE
    if not qualified():
        return {'status': 'unsupported', 'reason': f'Profile editing needs the qualified Hermes {HERMES_RELEASE} runtime'}
    operation = params['operation']
    fields = {
        'profiles_list': {'operation'},
        'profile_read': {'operation', 'profileId'},
        'profile_create': {'operation', 'profileId', 'sourceProfileId', 'template'},
        'profile_save': {'operation', 'profileId', 'displayName', 'description', 'instructions', 'expectedRevision'},
        'profile_delete': {'operation', 'profileId', 'confirmation', 'expectedRevision'},
    }
    if operation not in fields or set(params) - fields[operation]:
        raise AdapterValidationError('Invalid profile operation')
    if operation == 'profiles_list':
        return {'status': 'ok', 'profiles': await editable_profiles()}
    profile_id = editable_profile_id(params.get('profileId'))
    if operation == 'profile_read':
        result = {'status': 'ok', 'profile': await editable_profile_snapshot(profile_id)}
        if profile_id == 'assistant-companion':
            # The app's own characters. Avatar's saved profile holds the one in
            # use; the app copies these into it and never reads SOUL.md back.
            from hermes_companion import BUILTIN_PERSONAS, BUILTIN_TITLES, avatar_mode_pref
            result['avatarCharacters'] = {'mode': 'avatar' if avatar_mode_pref() else 'assistant', **{
                mode: {'name': BUILTIN_TITLES[mode], 'instructions': BUILTIN_PERSONAS[mode]} for mode in BUILTIN_PERSONAS}}
        return result
    if busy:
        return {'status': 'busy', 'reason': 'Let the current conversation and work finish, then try again'}
    if profile_id in PROFILES and operation in {'profile_create', 'profile_delete'}:
        raise AdapterValidationError('Avatar and General are built-in profiles')
    from hermes_cli import profiles as native
    from hermes_cli.web_routers.profiles import update_profile_soul, update_profile_description_endpoint, delete_profile_endpoint
    from hermes_cli.web_models import ProfileSoulUpdate, ProfileDescriptionUpdate
    if operation == 'profile_create':
        source = editable_profile_id(params.get('sourceProfileId', 'default'))
        if source == 'assistant-companion':
            raise AdapterValidationError('Duplicate an execution profile; Avatar has conversation-only tool permissions')
        template = params.get('template', 'general')
        if template not in PROFILE_TEMPLATES:
            raise AdapterValidationError('Choose General, Research, Coding or Vision')
        original = await editable_profile_snapshot(source)
        if len(await editable_profiles()) >= 128:
            raise AdapterValidationError('Manage this many profiles in Hermes directly')
        title, description, extra = PROFILE_TEMPLATES[template]
        # Native cloning owns credential/provider policy, skills, curated memory,
        # channel stripping and atomic directory publication. No separate runtime.
        home = await asyncio.to_thread(native.create_profile, profile_id, clone_from=source,
                                       clone_config=True, clone_channels=False, no_alias=True)
        await asyncio.to_thread(_enable_bot_mode, profile_id)
        from hermes_companion import execution_identity
        inherited = execution_identity(original['instructions'])
        if template == 'general' and inherited != original['instructions']:
            await update_profile_soul(profile_id, ProfileSoulUpdate(content=inherited))
        if template != 'general':
            content = inherited.rstrip() + '\n\n' + extra
            if len(content.encode('utf-8')) > 60 * 1024:
                return {'status': 'ok', 'profile': await editable_profile_snapshot(profile_id),
                        'reason': 'Profile created. Its inherited instructions are too long to append the template; edit them in Hermes'}
            await update_profile_soul(profile_id, ProfileSoulUpdate(content=content))
            await update_profile_description_endpoint(profile_id, ProfileDescriptionUpdate(description=description))
            await asyncio.to_thread(native.write_profile_meta, home, display_name=title)
            await asyncio.to_thread(_ensure_bot_mode_meta, home, title)
        else:
            copy_name = (original['displayName'] + ' copy')[:128]
            await asyncio.to_thread(native.write_profile_meta, home, display_name=copy_name,
                                   description=original['description'], description_auto=False)
            await asyncio.to_thread(_ensure_bot_mode_meta, home, copy_name)
        return {'status': 'ok', 'profile': await editable_profile_snapshot(profile_id)}
    current = await editable_profile_snapshot(profile_id)
    if params.get('expectedRevision') != current['revision']:
        raise AdapterValidationError('This profile changed in Hermes. Reload it before saving or deleting; your draft is kept')
    home = native.get_profile_dir(profile_id)
    if home.is_symlink() or (home / 'SOUL.md').is_symlink():
        raise AdapterValidationError('Manage linked profiles in Hermes directly')
    from hermes_cli.active_sessions import active_session_registry_snapshot
    if await asyncio.to_thread(active_session_registry_snapshot, registry_home=home, strict=True):
        return {'status': 'busy', 'reason': 'Close this profile’s active Hermes sessions before changing or deleting it'}
    if operation == 'profile_delete':
        if params.get('confirmation') != profile_id:
            raise AdapterValidationError('Type the profile ID to confirm removal of its memories, skills and history')
        result = await delete_profile_endpoint(profile_id)
        if profile_configuration_path().exists():
            profiles = configured_profiles()
            if profiles.pop(profile_id, None) is not None:
                from utils import atomic_json_write
                await asyncio.to_thread(atomic_json_write, profile_configuration_path(),
                    {'version': 1, 'profiles': profiles}, mode=0o600, fsync_dir=True)
        return {'status': 'ok', 'profiles': await editable_profiles(),
                **({'reason': 'Profile removed; Hermes identity cleanup is pending. Run Hermes doctor for details'}
                   if result.get('settlement_pending') else {})}
    name, description, content = (params.get(key) for key in ('displayName', 'description', 'instructions'))
    if (not isinstance(name, str) or not name.strip() or len(name) > 128
            or not isinstance(description, str) or len(description) > 2000
            or not isinstance(content, str) or len(content.encode('utf-8')) > 60 * 1024):
        raise AdapterValidationError('Use a name under 128 characters, a short role, and instructions under 60 KiB')
    await update_profile_soul(profile_id, ProfileSoulUpdate(content=content))
    await update_profile_description_endpoint(profile_id, ProfileDescriptionUpdate(description=description))
    await asyncio.to_thread(native.write_profile_meta, home, display_name=name.strip())
    await asyncio.to_thread(_ensure_bot_mode_meta, home, name.strip())
    return {'status': 'ok', 'profile': await editable_profile_snapshot(profile_id)}


async def approvals_snapshot():
    from hermes_cli.profiles import list_profiles
    from hermes_cli.web_server_profiles import _config_profile_scope
    from hermes_cli.config import load_config
    from approval.context import _normalize_approval_mode
    profiles = sorted(set(['default', *[item.name for item in list_profiles(lazy_skill_count=True)]]))
    modes = {}
    for profile in profiles:
        with _config_profile_scope(profile):
            modes[profile] = _normalize_approval_mode((load_config().get('approvals') or {}).get('mode', 'manual'))
    revision = 'sha256:' + hashlib.sha256(json.dumps(modes, sort_keys=True).encode()).hexdigest()
    unique = set(modes.values())
    return {'mode': next(iter(unique)) if len(unique) == 1 else 'mixed',
            'alwaysAllow': unique == {'off'}, 'mixed': len(unique) > 1,
            'revision': revision, 'profiles': profiles}


def credential_revision():
    path = root_home() / 'runtime' / 'assistant-credential-revision.json'
    try:
        return json.loads(path.read_text(encoding='utf-8')).get('revision', '')
    except (OSError, ValueError):
        return ''


def bump_credential_revision():
    import uuid
    from utils import atomic_json_write
    atomic_json_write(root_home() / 'runtime' / 'assistant-credential-revision.json',
        {'revision': uuid.uuid4().hex}, mode=0o600, fsync_dir=True)


def restore_oauth_assignment():
    # Native sign-in may update the main model (Nous guest promotion). The
    # connection action never assigns a role. Recover even if its UI disappears
    # or the process exits after saving credentials but before projecting approval.
    path = root_home() / 'runtime' / 'assistant-oauth-assignment.json'
    if not path.exists():
        return
    from hermes_cli.web_server_profiles import _config_profile_scope
    from hermes_cli.config import save_config, load_config
    value = json.loads(path.read_text(encoding='utf-8'))
    if set(value) != {'model'} or not isinstance(value['model'], dict):
        raise AdapterValidationError('Invalid sign-in recovery record')
    with _config_profile_scope('default'):
        current = load_config()
        current['model'] = value['model']
        save_config(current)
    bump_credential_revision()
    path.unlink()


def probe_model_inference(profile, provider, model, purpose, *, endpoint=None):
    """Shared bounded native inference proof for setup and model assignment; executes no tools."""
    from hermes_cli.web_server_profiles import _config_profile_scope
    from hermes_cli.config import load_config_readonly
    from hermes_constants import resolve_reasoning_config
    install_route_guards()
    from agent.auxiliary_client import call_llm
    token = _VALIDATION_SCOPE.set(True)
    try:
        with _config_profile_scope(profile):
            # Native normalized clients own auth and API translation.
            # This compatibility tool is a schema probe, never executed.
            messages = [{'role': 'system', 'content': 'Follow the requested compatibility check precisely.'}, {'role': 'user', 'content': 'Reply with OK.'}]
            # The output allowance includes reasoning tokens on these APIs.
            # A tiny visible acknowledgement can still require more than 64.
            route = dict(endpoint or {})
            options = dict(provider=provider, model=model, messages=messages, temperature=0, max_tokens=512, timeout=30, **route)
            # Main turns share Hermes's resolver with ACP, CLI and Serve. The
            # native auxiliary client resolves its own task settings instead.
            task = {'vision': 'vision', 'planning': 'kanban_decomposer'}.get(purpose)
            reasoning = None if task else resolve_reasoning_config(load_config_readonly(), model)
            if task:
                options['task'] = task
            if reasoning is not None:
                options['reasoning_config'] = reasoning
            if purpose in {'conversation', 'planning', 'workers', 'coding', 'research'}:
                options['tools'] = [{'type': 'function', 'function': {'name': 'assistant_compatibility_probe', 'description': 'Confirm compatibility by calling this function with value OK.', 'parameters': {'type': 'object', 'properties': {'value': {'type': 'string'}}, 'required': ['value'], 'additionalProperties': False}}}]
                messages[1]['content'] = 'Call assistant_compatibility_probe with value OK. Do not answer with text.'
                print('AVATAR_READINESS stage=tool-compatibility', file=sys.stderr, flush=True)
                response = call_llm(**options)
                calls = getattr(response.choices[0].message, 'tool_calls', None) or []
                if not any(call.function.name == 'assistant_compatibility_probe' and json.loads(call.function.arguments).get('value') == 'OK' for call in calls):
                    raise AdapterValidationError('This model did not pass the native tool-calling compatibility check')
            elif purpose == 'vision':
                # A generated solid green PNG fixture, no user data.
                import base64, struct, zlib
                def chunk(kind, value):
                    return struct.pack('!I', len(value)) + kind + value + struct.pack('!I', zlib.crc32(kind + value) & 0xffffffff)
                png = b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', struct.pack('!2I5B', 16, 16, 8, 2, 0, 0, 0)) + chunk(b'IDAT', zlib.compress((b'\0' + b'\0\xff\0' * 16) * 16)) + chunk(b'IEND', b'')
                messages[1]['content'] = [{'type': 'text', 'text': 'What color is this solid image? Reply with the color only.'}, {'type': 'image_url', 'image_url': {'url': 'data:image/png;base64,' + base64.b64encode(png).decode()}}]
                response = call_llm(**options)
                if 'green' not in str(response.choices[0].message.content).lower():
                    raise AdapterValidationError('This model did not pass the native image compatibility check')
            # Every cloud binding also has to stream through Hermes.
            messages[1]['content'] = 'Reply with OK.'
            print('AVATAR_READINESS stage=stream-compatibility', file=sys.stderr, flush=True)
            stream = call_llm(provider=provider, model=model, messages=messages, temperature=0, max_tokens=512, timeout=30,
                              stream=True, reasoning_config=reasoning, task=task, **route)
            try:
                text = ''.join(str(getattr(choice.delta, 'content', '') or '') for event in stream for choice in getattr(event, 'choices', []))
            finally:
                close = getattr(stream, 'close', None)
                if close:
                    close()
            if not text.strip():
                raise AdapterValidationError('Native streaming compatibility check did not produce a reply')
    finally:
        _VALIDATION_SCOPE.reset(token)
    return {'toolCalling': purpose in {'conversation', 'planning', 'workers', 'coding', 'research'}, 'streaming': True}


class ModelsBridge:
    def __init__(self, companion=None, native_idle=None):
        if companion is None and native_idle is None:
            raise ValueError('Model management requires its runtime owner')
        self.native_idle = native_idle
        if getattr(companion, 'role', 'worker') == 'worker':
            rollback_configuration_transaction()
            restore_oauth_assignment()
        install_route_guards()
        self.companion = companion
        self.validated = set()
        self.oauth_sessions = {}
        self.control_lock = asyncio.Lock()

    @property
    def busy(self):
        return self.oauth_pending or (not self.native_idle() if self.native_idle else bool(self.companion.tasks or self.companion.offers or any(state.is_running or state.command_op for state in self.companion.runtime['attached'].values())))

    @property
    def oauth_pending(self):
        return any(item.get('status') == 'pending' for item in self.oauth_sessions.values())

    async def reconcile_oauth(self):
        # Observe Hermes' existing native poller from the existing ACP lifecycle
        # tick. No UI-owned login completion and no additional scheduler.
        if not self.oauth_pending:
            return
        from hermes_cli.web_routers import oauth
        for sid, item in list(self.oauth_sessions.items()):
            if item['status'] != 'pending':
                continue
            try:
                result = await oauth.poll_oauth_session(item['provider'], sid)
                status = result['status']
            except Exception:
                status = 'unavailable'
            if status != 'pending':
                await asyncio.to_thread(restore_oauth_assignment)
                item['status'] = status
                self.validated.clear()

    def status(self, refresh=False):
        compatible = qualified()
        dispatch = False
        if self.companion is not None:
            from hermes_team import qualified as team_qualified
            dispatch = compatible and team_qualified()
        configuration = read_configuration()
        # Connection and assignment recovery must not require a working model or
        # a fully pin-qualified management surface. Auth-store quarantine
        # (expired Nous refresh) is enough to guide sign-in.
        try:
            connections = connection_status(refresh)
        except Exception:
            connections = []
        recovery = provider_recovery(configuration, connections)
        result = {'status': 'ok', 'configuration': configuration,
                'pendingOAuth': [dict(connectionId=item['connectionId'], sessionId=sid, verificationUrl=item['verificationUrl'], userCode=item['userCode']) for sid, item in self.oauth_sessions.items() if item['status'] == 'pending'],
                'connections': connections, 'tasks': self.task_status() if compatible else [], 'usage': self.usage_status() if compatible else [],
                'providerRecovery': recovery,
                'capability': {'version': 1, 'management': compatible, 'taskDispatch': dispatch,
                               **({} if compatible else {'reason': 'Installed Hermes management sources are unsupported'})}}
        if recovery:
            primary = recovery[0]
            result['reason'] = primary.get('reason') or f"{primary.get('name', 'Provider')} needs attention"
            if primary.get('nextAction'):
                result['nextAction'] = primary['nextAction']
            if primary.get('connectionId'):
                result['connectionId'] = primary['connectionId']
        elif not compatible:
            result['reason'] = 'Model assignment changes need a qualified Hermes release. Provider sign-in remains available below.'
        return result

    def usage_status(self):
        from hermes_cli.web_routers.analytics import _get_models_analytics
        from hermes_cli.web_server_sessions import _session_db_path_for_profile
        results = []
        for profile in scoped_profiles():
            if not _session_db_path_for_profile(profile).exists():
                continue
            try:
                payload = _get_models_analytics(30, profile)
                for row in payload.get('models', []):
                    results.append({'profileId': profile, 'model': row.get('model', ''),
                        'inputTokens': row.get('input_tokens'), 'outputTokens': row.get('output_tokens'),
                        'actualCostUsd': row.get('actual_cost'), 'estimatedCostUsd': row.get('estimated_cost')})
            except Exception:
                # Missing accounting is unavailable, not an invented billing limit.
                continue
        return results

    def task_status(self):
        if self.companion is None:
            return []  # Native goals retain their separate durable projection.
        from hermes_cli import kanban_db as kb
        from hermes_team import BOARD, board_connection, task_origin
        if not kb.kanban_db_path(board=BOARD).exists():
            return []
        configuration = read_configuration()
        with board_connection() as conn:
            rows = kb.list_tasks(conn, limit=100)
        result = []
        for row in rows:
            origin = task_origin(row)
            if row.assignee != 'default' or not origin:
                continue
            ref = role_reference(configuration, row.assignee)
            if row.model_override:
                provider = row.provider_override or ref['provider']
                connection = next((key for key, entry in CONNECTIONS.items() if entry[0] == provider), None)
                if connection is None:
                    continue
                ref = model_ref(provider, row.model_override, connection)
            result.append({'taskId': row.id, 'profileId': row.assignee,
                'state': 'paused' if origin.get('pausedAt') and row.status not in {'done', 'archived'} else row.status, 'model': ref})
        return result

    async def task_override(self, task_id, ref):
        validate_reference(ref)
        from hermes_cli import kanban_db as kb
        from hermes_team import board_connection, task_origin
        with board_connection() as conn:
            row = kb.get_task(conn, task_id)
            if not row or not task_origin(row) or row.status not in {'ready', 'todo', 'triage'} or row.current_run_id is not None:
                return {'status': 'busy', 'reason': 'Only queued tasks can change model; active attempts retain their snapshot'}
            # User selects only from already configured/validated role assignments.
            if ref not in read_configuration()['assignments'].values():
                return {'status': 'unavailable', 'reason': 'Choose a model from your configured role assignments'}
            kb.set_model_override(conn, task_id, ref['model'], provider=ref['provider'])
        return await asyncio.to_thread(self.status)

    async def validate(self, purpose, reference):
        validate_reference(reference)
        if purpose not in PURPOSES:
            raise AdapterValidationError('Unknown model purpose')
        from hermes_cli.web_server_profiles import _config_profile_scope
        from hermes_cli.runtime_provider import resolve_runtime_provider
        from agent.models_dev import get_model_capabilities
        profile = 'assistant-companion' if purpose == 'conversation' else 'default'
        if reference['provider'] == 'llamacpp':
            if self.native_idle is None or purpose not in {'conversation', 'workers'}:
                raise AdapterValidationError('Choose a managed main model on the native Hermes host')
            from hermes_local_runtime import managed_endpoint
            endpoint = await asyncio.to_thread(managed_endpoint)
            if endpoint is None:
                raise AdapterValidationError('Start the managed local model in Local Models')
            await asyncio.to_thread(probe_model_inference, profile, 'custom', reference['model'], purpose, endpoint=endpoint)
            self.validated.add((purpose, json.dumps(reference, sort_keys=True)))
            return {'status': 'ok', 'validated': reference}
        def check():
            with _config_profile_scope(profile):
                # Native resolver enforces credential scope/provider compatibility.
                resolve_runtime_provider(requested=reference['provider'], target_model=reference['model'])
                caps = get_model_capabilities(provider=reference['provider'], model=reference['model'])
                if caps and purpose in {'conversation', 'planning', 'workers', 'coding', 'research'} and caps.supports_tools is False:
                    raise AdapterValidationError('This model does not support operational tool calling')
                if caps and purpose == 'vision' and caps.supports_vision is False:
                    raise AdapterValidationError('This model does not support vision')
        await asyncio.to_thread(check)
        if reference['provider'] in {'nous', 'openai-codex'}:
            # A signed-out OAuth provider can only fail the probe below with an
            # opaque provider error. Say so before any inference request.
            from hermes_cli.auth import get_auth_status
            state = await asyncio.to_thread(get_auth_status, reference['provider'])
            if isinstance(state, dict) and state.get('logged_in') is False:
                label = next((entry[1] for entry in CONNECTIONS.values() if entry[0] == reference['provider']), 'This provider')
                raise AdapterValidationError(f'{label} is signed out. Sign in to {label} in AI models, then choose the model again.')
        if reference['provider'] == 'ollama':
            from hermes_cli.web_routers.config_env import _probe_openai_compatible_models
            from hermes_cli.config import load_config
            await asyncio.to_thread(ensure_local_connection)
            def endpoint():
                with _config_profile_scope('default'):
                    return load_config()['providers']['ollama']['base_url']
            _, response = await _probe_openai_compatible_models(await asyncio.to_thread(endpoint), None)
            available = [item.get('id') for item in response.json().get('data', [])] if response is not None and response.is_success else []
            if reference['model'] not in available:
                raise AdapterValidationError('Download and verify this Ollama model before assigning it')
            if purpose == 'vision':
                from agent.model_metadata import query_ollama_supports_vision
                if await asyncio.to_thread(query_ollama_supports_vision, reference['model'], await asyncio.to_thread(endpoint)) is not True:
                    raise AdapterValidationError('Hermes could not verify vision support for this local model')
        # Local availability follows Assistant's existing Ollama pull path.
        # Cloud exact IDs require a real native inference probe, never a catalog claim.
        if reference['provider'] != 'ollama' or purpose in {'conversation', 'planning', 'workers', 'coding', 'research'}:
            try:
                await asyncio.to_thread(probe_model_inference, profile, reference['provider'], reference['model'], purpose)
            except AdapterValidationError:
                raise
            except Exception as error:
                if getattr(error, 'status_code', None) in (400, 422):
                    # The provider took the request but refused its shape: image
                    # input or tool schemas are the only parts that vary by model.
                    if purpose == 'vision':
                        raise AdapterValidationError('This model does not accept image input (provider HTTP %s). Choose a vision-capable model.' % error.status_code) from None
                    raise AdapterValidationError('This model rejected the tool-calling compatibility check (provider HTTP %s). Choose a model that supports tools.' % error.status_code) from None
                raise
        self.validated.add((purpose, json.dumps(reference, sort_keys=True)))
        return {'status': 'ok', 'validated': reference}

    async def apply(self, value):
        validate_configuration(value)
        if self.busy:
            return {'status': 'busy', 'reason': 'Assignments apply after their managed owners become idle'}
        old = read_configuration()
        migrated = profile_configuration_path().exists()
        if migrated and any(value.get(key) != old.get(key) for key in ('assignments', 'fallbacks', 'modelInheritance')):
            raise AdapterValidationError('Change model selections in Profiles')
        for purpose, ref in value['assignments'].items():
            if old['assignments'].get(purpose) != ref and (purpose, json.dumps(ref, sort_keys=True)) not in self.validated:
                raise AdapterValidationError('Validate changed assignments before saving')
        for purpose, entries in value['fallbacks'].items():
            for ref in entries:
                if ref not in old['fallbacks'].get(purpose, []) and (purpose, json.dumps(ref, sort_keys=True)) not in self.validated:
                    raise AdapterValidationError('Validate fallback models before saving')
        # Rollout qualification is a source/model/hardware receipt, not a UI toggle.
        if value['enabled']:
            if self.companion is None:
                return {'status': 'unsupported', 'reason': 'Native work uses its existing goal admission, not the legacy team dispatcher'}
            from hermes_team import qualification_matches
            if not qualification_matches(value):
                return {'status': 'unavailable', 'reason': 'Team qualification has not passed for these assignments. Keep the existing companion enabled while qualifying.'}
        await asyncio.to_thread(begin_configuration_transaction)
        try:
            result = await self.apply_native(value)
        except BaseException:
            await asyncio.to_thread(rollback_configuration_transaction)
            raise
        (root_home() / 'runtime' / 'assistant-models-transaction.json').unlink()
        return result

    async def apply_native(self, value):
        migrated = profile_configuration_path().exists()
        if not migrated:
            await asyncio.to_thread(ensure_local_connection)
            profiles = migrate_assignments(value)['profiles']
            for profile in scoped_profiles():
                await apply_profile_models(profile, profiles[profile])
        from hermes_cli.web_server_profiles import _config_profile_scope
        from hermes_cli.config import save_config, load_config
        def coordination():
            with _config_profile_scope('default'):
                config = load_config()
                toolsets = list((config.get('platform_toolsets') or {}).get('acp') or ['hermes-acp'])
                if value['enabled'] and 'kanban' not in toolsets:
                    toolsets.append('kanban')
                save_config({'kanban': {'dispatch_in_gateway': False, 'orchestrator_profile': 'default',
                                        'default_assignee': 'default', 'dispatch_profiles': ['default']},
                             'platform_toolsets': {'acp': toolsets}}, merge_existing=True)
        await asyncio.to_thread(coordination)
        from utils import atomic_json_write
        legacy = read_legacy_configuration() if migrated else value
        await asyncio.to_thread(atomic_json_write, configuration_path(),
            dict(legacy, enabled=value['enabled'], goalMaxTurns=value['goalMaxTurns']), mode=0o600, fsync_dir=True)
        return await asyncio.to_thread(self.status)

    async def profile_model_status(self, profile_id, snapshot=None, connections=None):
        snapshot = snapshot or await editable_profile_snapshot(profile_id)
        connections = connections if connections is not None else await asyncio.to_thread(connection_status)
        ref = profile_reference(profile_id, snapshot.get('provider'), snapshot.get('model'))
        catalog = [{'id': item['id'], 'name': item['name'],
                    'models': list(dict.fromkeys(model for model in item['models'] if isinstance(model, str) and 0 < len(model) <= 160)),
                    'allowsExactModel': item['authentication'] != 'local'}
                   for item in connections if item['configured']]
        selected = next((item for item in catalog if ref and item['id'] == ref['connectionId']), None)
        result = {'supported': True, 'provider': snapshot.get('provider') or 'ollama',
                  'availableModels': (selected or {}).get('models', [])[:256], 'connections': catalog,
                  'profileRevision': snapshot['revision']}
        if ref:
            result.update(selection=public_reference(ref), selectedModel=ref['model'])
        return {'status': 'ok', 'modelStatus': result}

    async def configure_profile_model(self, params):
        if set(params) - {'operation', 'profileId', 'connectionId', 'model', 'expectedRevision'}:
            raise AdapterValidationError('Invalid profile model operation')
        busy = {'status': 'busy', 'reason': 'Wait until conversations and work are idle before changing models'}
        # The ACP companion's host restarts its owners after a save, so it waits for them.
        # The native host restarts nothing: like Hermes' own model save, the change applies
        # to new sessions, and Hermes counts its own startup as work in flight.
        if self.native_idle is None and self.busy:
            return busy
        profile = params.get('profileId')
        if profile not in PROFILES:
            profile = editable_profile_id(profile)
        snapshot = await editable_profile_snapshot(profile)
        if params.get('expectedRevision') != snapshot['revision']:
            return {'status': 'conflict', 'profile': snapshot}
        catalog = await asyncio.to_thread(connection_status)
        chosen = next((item for item in catalog if item['id'] == params.get('connectionId')), None)
        if chosen and chosen['authentication'] == 'local' and params.get('model') not in chosen['models']:
            # The host prepares a local model (for example its 64K-context copy) just before this call,
            # after the cached inventory was read. Read the live inventory once before rejecting it.
            catalog = await asyncio.to_thread(connection_status, True)
        connections = {item['id']: item for item in catalog if item['configured']}
        profiles = configured_profiles()
        previous = profiles.get(profile, {})
        entry = dict(previous)
        selection = {'connectionId': params.get('connectionId'), 'model': params.get('model')}
        current = profile_reference(profile, snapshot.get('provider'), snapshot.get('model'))
        entry['model'] = current if current and selection == public_reference(current) else resolve_profile_reference(selection, connections)
        # Only starting the managed local runtime takes memory from work in flight.
        if entry['model']['provider'] == 'llamacpp' and entry['model'] != current and self.busy:
            from hermes_local_runtime import managed_endpoint
            if await asyncio.to_thread(managed_endpoint) is None:
                return busy
        profiles[profile] = entry
        await self.persist_profile_models(profiles, [profile], prepare_local_profile=profile if entry['model'] != current else None)
        return await self.profile_model_status(profile, connections=catalog)

    async def persist_profile_models(self, profiles, targets, prepare_local_profile=None):
        if not profile_configuration_path().exists() and configuration_path().exists():
            targets.extend(item['profileId'] for item in await editable_profiles()
                           if item['profileId'] in profiles and item['profileId'] not in targets)
        from utils import atomic_json_write
        before = await asyncio.to_thread(begin_configuration_transaction, profiles=targets)
        try:
            if (not profile_configuration_path().exists() and configuration_path().exists()
                    and not (root_home() / 'runtime' / 'assistant-profile-models-before.json').exists()):
                backup = {name: value for name, value in before.items() if name.endswith('config.yaml')}
                await asyncio.to_thread(atomic_json_write, root_home() / 'runtime' / 'assistant-profile-models-before.json',
                    backup, mode=0o600, fsync_dir=True)
            for target in targets:
                if target == prepare_local_profile and profiles[target]['model']['provider'] == 'llamacpp':
                    await apply_profile_models(target, profiles[target], prepare_local=True)
                else:
                    await apply_profile_models(target, profiles[target])
            await asyncio.to_thread(atomic_json_write, profile_configuration_path(),
                {'version': 1, 'profiles': profiles}, mode=0o600, fsync_dir=True)
        except BaseException:
            await asyncio.to_thread(rollback_configuration_transaction)
            raise
        (root_home() / 'runtime' / 'assistant-models-transaction.json').unlink()
    async def request(self, params):
        async with self.control_lock:
            return await self._request(params)

    async def _request(self, params):
        operation = params.get('operation')
        if isinstance(operation, str) and operation.startswith('local_runtime_'):
            if self.native_idle is None:
                return {'status': 'unsupported', 'reason': 'Local model setup requires the native Hermes host'}
            if operation in {'local_runtime_select', 'local_runtime_select_profile', 'local_runtime_auto_apply',
                             'local_runtime_update_engine'} and self.busy:
                return {'status': 'busy', 'reason': 'Finish active Hermes work before switching its model'}
            from hermes_local_runtime import request
            return await request(params)
        if not qualified():
            # Rollback changes only the Assistant-owned flag. It is independent
            # of a newly installed Hermes release accepting the management API.
            # Status, OAuth and connection reads stay available so expired Nous
            # sign-in can recover even when assignment APIs are pin-mismatched.
            value = params.get('configuration')
            current = read_configuration()
            if operation in {'status', 'refresh'}:
                return self.status(refresh=operation == 'refresh')
            if operation in {'oauth_start', 'oauth_poll', 'oauth_cancel', 'connect', 'disconnect',
                             'profiles_list', 'profile_read', 'approvals_read',
                             'role_routing_status'}:
                pass
            elif operation == 'configure' and value == dict(current, enabled=False):
                import tempfile
                path = configuration_path(); path.parent.mkdir(parents=True, exist_ok=True)
                fd, temporary = tempfile.mkstemp(dir=path.parent)
                try:
                    with os.fdopen(fd, 'w') as output:
                        json.dump(value, output); output.flush(); os.fsync(output.fileno())
                    os.replace(temporary, path)
                finally:
                    Path(temporary).unlink(missing_ok=True)
                return {'status': 'ok', 'configuration': value, 'connections': [], 'capability': {'version': 1, 'management': False, 'taskDispatch': False}}
            else:
                return {'status': 'unsupported', 'reason': 'This Hermes version does not support model management'}
        if self.companion is None and operation in {'goal_pause', 'goal_resume', 'goal_status', 'goal_stop', 'task_override'}:
            return {'status': 'unsupported', 'reason': 'Use the native task controls for this work'}
        try:
            if operation == 'profile_model_status' and set(params) == {'operation', 'profileId'}:
                return await self.profile_model_status(params['profileId'])
            if operation == 'profile_model_configure':
                return await self.configure_profile_model(params)
            if operation == 'profile_preferences':
                from hermes_companion import PROFILE, REPLY_LENGTH_GUIDANCE, configure_profile_preferences
                length = params.get('avatarReplyLength')
                profile = editable_profile_id(params.get('profileId'))
                apply = params.get('apply')
                if (set(params) - {'operation', 'profileId', 'avatarReplyLength', 'apply'}
                        or type(apply) is not bool
                        or ('avatarReplyLength' in params and (profile != PROFILE or not isinstance(length, str)
                                                             or length not in REPLY_LENGTH_GUIDANCE))):
                    raise AdapterValidationError('Invalid profile preferences')
                if apply and self.busy:
                    return {'status': 'busy', 'reason': 'Finish active Hermes work before updating profile preferences'}
                changed = await asyncio.to_thread(configure_profile_preferences, profile, length, apply=apply)
                return {'status': 'ok', 'changed': changed}
            if operation in {'approvals_read', 'approvals_save'}:
                snapshot = await approvals_snapshot()
                if operation == 'approvals_save':
                    if (set(params) != {'operation', 'mode', 'expectedRevision'}
                            or params['mode'] not in ('smart', 'manual', 'off') or params['expectedRevision'] != snapshot['revision']):
                        raise AdapterValidationError('Approval settings changed; reload before saving')
                    from hermes_cli.web_routers.config_env import update_config
                    from hermes_cli.web_models import ConfigUpdate
                    for profile in snapshot['profiles']:
                        await update_config(ConfigUpdate(config={'approvals': {'mode': params['mode']}}, profile=profile))
                    snapshot = await approvals_snapshot()
                return {'status': 'ok', 'approvals': snapshot}
            if operation == 'bot_chat_history_read':
                if set(params) - {'afterSeq'} != {'operation', 'sessionId'}:
                    raise AdapterValidationError('Invalid Bot Chat history request')
                from hermes_delegation import read_bot_chat_history
                return await asyncio.to_thread(read_bot_chat_history, params['sessionId'], params.get('afterSeq', 0))
            if operation == 'bot_approvals_read':
                if set(params) != {'operation', 'deliveries'}:
                    raise AdapterValidationError('Invalid teammate approval request')
                from hermes_delegation import read_bot_approvals
                return await asyncio.to_thread(read_bot_approvals, params['deliveries'])
            if operation == 'bot_approval_answer':
                if set(params) != {'operation', 'deliveryId', 'profileId', 'promptId', 'generation', 'choice'}:
                    raise AdapterValidationError('Invalid teammate approval answer')
                from hermes_delegation import answer_bot_approval
                return await asyncio.to_thread(answer_bot_approval, params['deliveryId'], params['profileId'],
                                               params['promptId'], params['generation'], params['choice'])
            if operation in {'profiles_list', 'profile_read', 'profile_create', 'profile_save', 'profile_delete'}:
                # List/read never need a working model and must stay available on
                # the ACP owner so Settings can recover providers. Mutations stay
                # on the native gateway when this process also owns chat turns.
                if self.companion is not None and operation not in {'profiles_list', 'profile_read'}:
                    return {'status': 'unsupported', 'reason': 'Profile editing requires the native Hermes gateway. List and provider status remain available here.'}
                return await manage_profiles(params, self.busy)
            if operation == 'avatar_llama_register':
                if set(params) != {'operation', 'baseUrl', 'model', 'contextTokens', 'vision'}:
                    raise AdapterValidationError('Invalid Avatar llama.cpp registration')
                return await asyncio.to_thread(avatar_llama_register, params['baseUrl'], params['model'], params['contextTokens'],
                                               params['vision'])
            if operation == 'strata_status':
                if set(params) - {'operation', 'endpoint'}:
                    raise AdapterValidationError('Invalid Strata status request')
                return await asyncio.to_thread(strata_status, params.get('endpoint'))
            if operation == 'local_engines_list':
                if set(params) != {'operation'}:
                    raise AdapterValidationError('Invalid local engines list request')
                return await asyncio.to_thread(local_engines_list)
            if operation == 'local_engine_probe':
                if set(params) - {'operation', 'baseUrl', 'apiKey', 'preset'} or 'baseUrl' not in params:
                    raise AdapterValidationError('Invalid local engine probe request')
                return await asyncio.to_thread(local_engine_probe, params)
            if operation == 'local_engine_register':
                allowed = {'operation', 'id', 'name', 'kind', 'baseUrl', 'apiKey', 'clearApiKey', 'contextTokens', 'supportsVision', 'defaultModel'}
                if set(params) - allowed or not {'name', 'baseUrl'} <= set(params):
                    raise AdapterValidationError('Invalid local engine registration request')
                return await asyncio.to_thread(local_engine_register, params)
            if operation == 'local_engine_remove':
                if set(params) != {'operation', 'engineId'}:
                    raise AdapterValidationError('Invalid local engine removal request')
                return await asyncio.to_thread(local_engine_remove, params.get('engineId'))
            if operation == 'local_engine_test':
                if set(params) != {'operation', 'engineId', 'model'}:
                    raise AdapterValidationError('Invalid local engine test request')
                return await asyncio.to_thread(local_engine_test, params)
            if operation in {'status', 'refresh'}:
                return await asyncio.to_thread(self.status, operation == 'refresh')
            if operation in {'connect', 'disconnect'}:
                if self.busy:
                    return {'status': 'busy', 'reason': 'Wait until managed owners are idle before changing credentials'}
                spec = CONNECTIONS.get(params.get('connectionId'))
                if spec and spec[2] == 'oauth' and operation == 'disconnect':
                    from hermes_cli.web_routers.oauth import disconnect_oauth_provider
                    for profile in profiles_using_connection(params['connectionId']):
                        await disconnect_oauth_provider(spec[0], self.oauth_request(), profile=profile)
                elif not spec and operation == 'disconnect':
                    await asyncio.to_thread(delete_unmanaged_custom_connection, params.get('connectionId'))
                else:
                    await asyncio.to_thread(save_connection, params, operation == 'disconnect')
                await asyncio.to_thread(bump_credential_revision)
                self.validated.clear()
                return await asyncio.to_thread(self.status)
            if operation in {'oauth_start', 'oauth_poll', 'oauth_cancel'}:
                from hermes_cli.web_routers import oauth
                spec = CONNECTIONS.get(params.get('connectionId'))
                if not spec or spec[2] != 'oauth':
                    raise AdapterValidationError('Choose an OAuth connection')
                sid = params.get('sessionId')
                if operation == 'oauth_start':
                    if self.busy:
                        return {'status': 'busy'}
                    from hermes_cli.web_server_profiles import _config_profile_scope
                    from hermes_cli.config import load_config
                    from utils import atomic_json_write
                    with _config_profile_scope('default'):
                        model = load_config().get('model', {})
                    await asyncio.to_thread(atomic_json_write, root_home() / 'runtime' / 'assistant-oauth-assignment.json', {'model': model}, mode=0o600, fsync_dir=True)
                    try:
                        result = await oauth.start_oauth_login(spec[0], self.oauth_request())
                    except BaseException:
                        await asyncio.to_thread(restore_oauth_assignment)
                        raise
                    self.oauth_sessions[result['session_id']] = {'provider': spec[0], 'connectionId': params['connectionId'], 'status': 'pending',
                        'verificationUrl': result['verification_url'], 'userCode': result['user_code']}
                    return {'status': 'ok', 'sessionId': result['session_id'], 'verificationUrl': result['verification_url'], 'userCode': result['user_code']}
                session = self.oauth_sessions.get(sid)
                if not session or session['provider'] != spec[0]:
                    return {'status': 'unavailable', 'reason': 'Sign-in session expired or the native owner restarted. Start sign-in again.'}
                if operation == 'oauth_cancel':
                    await oauth.cancel_oauth_session(sid, self.oauth_request())
                    await asyncio.to_thread(restore_oauth_assignment)
                    self.oauth_sessions.pop(sid, None)
                    return {'status': 'ok', 'oauthStatus': 'cancelled'}
                await self.reconcile_oauth()
                status = session['status']
                if status != 'pending':
                    self.oauth_sessions.pop(sid, None)
                return {'status': 'ok', 'oauthStatus': status}
            if operation in {'goal_pause', 'goal_resume', 'goal_status', 'goal_stop'}:
                from hermes_cli import kanban_db as kb
                from hermes_team import board_connection, task_origin
                with board_connection() as conn:
                    row = kb.get_task(conn, params.get('taskId'))
                    origin = task_origin(row) if row else None
                if not origin:
                    return {'status': 'foreign'}
                key = origin['ticket']['delivery_id']
                if params.get('goalDeliveryId') is not None and params['goalDeliveryId'] != key:
                    return {'status': 'unavailable', 'reason': 'Goal ownership changed.'}
                if operation == 'goal_status':
                    with board_connection() as conn:
                        goal = kb.get_task(conn, origin['taskId'])
                        descendants = kb.list_tasks(conn, session_id=key)
                    state = ('stopped' if origin.get('cancelledAt') else 'blocked' if origin.get('blockedAt')
                        else 'paused' if origin.get('pausedAt') else 'completed' if goal and goal.status == 'done' and all(card.status == 'done' for card in descendants)
                        else 'blocked' if not goal or goal.status in {'blocked', 'archived'} else 'active')
                    return {'status': 'ok', 'goalDeliveryId': key, 'state': state}
                if operation == 'goal_stop':
                    return await self.companion.team.cancel(key)
                return await self.companion.team.resume(key) if operation == 'goal_resume' else await self.companion.team.cancel(key, paused=True)
            if operation == 'task_override':
                return await self.task_override(params.get('taskId'), params.get('model'))
            if operation == 'role_routing_status':
                if set(params) != {'operation'}:
                    raise AdapterValidationError('Invalid role routing status request')
                return {'status': 'ok', 'roleRouting': await asyncio.to_thread(read_role_routing)}
            if operation == 'role_routing_save':
                allowed = {'operation', 'roleRouting', 'localDeviceId', 'applyLocalProfiles'}
                if 'roleRouting' not in params or set(params) - allowed:
                    raise AdapterValidationError('Invalid role routing save request')
                apply_local = bool(params.get('applyLocalProfiles', False))
                if apply_local and self.busy:
                    return {'status': 'busy', 'reason': 'Wait until conversations and workers are idle before changing profile models'}
                saved = await asyncio.to_thread(
                    save_role_routing,
                    params['roleRouting'],
                    local_device_id=params.get('localDeviceId'),
                    apply_local_profiles=apply_local,
                )
                return {'status': 'ok', 'roleRouting': saved}
            if operation == 'role_execute':
                allowed = {'operation', 'profileId', 'prompt', 'modelOverride'}
                if not {'operation', 'profileId', 'prompt'} <= set(params) or set(params) - allowed:
                    raise AdapterValidationError('Invalid role execution request')
                executed = await asyncio.to_thread(
                    execute_role_turn,
                    params['profileId'],
                    params['prompt'],
                    params.get('modelOverride'),
                )
                return {'status': 'ok', **executed}
            if operation == 'validate':
                return await self.validate(params.get('purpose'), params.get('model'))
            if operation == 'configure':
                return await self.apply(params.get('configuration'))
            return {'status': 'unsupported'}
        except AdapterValidationError as error:
            return {'status': 'unavailable', 'reason': str(error)}
        except Exception as error:
            # Provider errors may include headers/tokens. Never relay raw exceptions.
            try:
                from hermes_cli.auth_constants import AuthError as HermesAuthError
            except ImportError:
                HermesAuthError = ()  # type: ignore
            if (HermesAuthError != () and isinstance(error, HermesAuthError)) or type(error).__name__ == 'AuthError':
                return auth_error_result(error)
            if getattr(error, 'status_code', None) == 429:
                return {'status': 'unavailable', 'reason': 'This provider has reached its request limit. Wait a moment, then try again. Your assignments are unchanged.'}
            if operation in {'approvals_read', 'approvals_save'}:
                return {'status': 'unavailable', 'reason': 'Hermes permissions could not be updated. Reload permissions to inspect the current settings before trying again'}
            if operation in {'profiles_list', 'profile_read', 'profile_create', 'profile_save', 'profile_delete'}:
                return {'status': 'unavailable', 'reason': 'Hermes could not finish this profile operation. Refresh profiles to check what was saved before trying again'}
            if operation in {'status', 'refresh', 'oauth_start', 'oauth_poll', 'oauth_cancel', 'connect', 'disconnect'}:
                return {'status': 'unavailable', 'reason': 'Hermes management is temporarily unavailable. Provider sign-in and model selection should still be retried from Settings.'}
            return {'status': 'unavailable', 'reason': provider_error_reason(error)
                    or f'Hermes could not complete this operation ({type(error).__name__}). Check the connection and exact model ID.'}

    @staticmethod
    def oauth_request():
        # The authenticated wrapper delegates login to the native OAuth route.
        from starlette.requests import Request
        from hermes_cli import web_server
        return Request({'type': 'http', 'method': 'POST', 'path': '/', 'headers': [(b'authorization', ('Bearer ' + web_server._SESSION_TOKEN).encode())], 'app': web_server.app})
