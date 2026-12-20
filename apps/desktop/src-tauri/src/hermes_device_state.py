"""Versioned fleet replication adapter; Hermes remains the memory/skill writer.

Only fact text, curated memory/user entries and opted-in portable skill packages
cross devices. No model config, SOUL, credentials, sessions or indexes are copied.
The immutable Assistant journal is committed before this idempotent materializer.
"""
import hashlib
import json
import re
import sys
from pathlib import Path

# The Hermes release this adapter is verified against. Equal to
# HERMES_NATIVE_QUALIFIED_VERSION in hermes_backend.rs.
HERMES_RELEASE = '1.0.0'
MAX_ITEMS = 4096
MAX_BYTES = 700 * 1024


def qualify():
    from hermes_cli.version_info import get_version_info
    if get_version_info().base_version != HERMES_RELEASE:
        raise ValueError('Installed Hermes replication contract is unsupported')


def decode(raw):
    value = json.loads(raw)
    if not isinstance(value, dict) or value.get('error') or value.get('success') is False:
        raise ValueError('Hermes rejected replication')
    return value


def key(value):
    identity = {k: v for k, v in value.items() if k != 'files'}
    if value['kind'] == 'skill':
        identity = {k: v for k, v in identity.items() if k != 'portability'}
    return hashlib.sha256(json.dumps(identity, sort_keys=True, separators=(',', ':'), ensure_ascii=False).encode()).hexdigest()


def text_file(path, root):
    if path.is_symlink() or any(p.is_symlink() for p in path.parents if p != root.parent):
        raise ValueError('Symlinked skills cannot be replicated')
    if not path.resolve().is_relative_to(root.resolve()):
        raise ValueError('Skill path escaped package')
    with path.open('rb') as stream:
        data = stream.read(65537)
    if len(data) > 65536:
        raise ValueError('Portable skill exceeds file budget')
    return data.decode('utf-8', errors='strict')


def portability(frontmatter, device_id):
    metadata = frontmatter.get('metadata') or {}
    tag = (metadata.get('assistant') or {}).get('portability') if isinstance(metadata, dict) else None
    platforms = frontmatter.get('platforms') or []
    if tag == 'portable' and not platforms:
        return {'kind': 'portable'}
    if tag in ('darwin', 'win32', 'linux'):
        return {'kind': 'os', 'os': tag}
    return {'kind': 'device', 'deviceId': device_id}


def snapshot_profile(profile, device_id):
    from tools.memory_tool import load_on_disk_store
    from tools.skills_tool import _skill_catalog, _safe_frontmatter, clear_skills_cache
    from hermes_constants import get_hermes_home
    from hermes_cli.config import load_config
    result = []
    store = load_on_disk_store()
    for target, entries in [('memory', store.memory_entries), ('user', store.user_entries)]:
        for text in entries:
            value = {'kind': target, 'profile': profile, 'text': text}
            if target == 'memory': value['provider'] = 'hermes.curated'
            result.append({'key': key(value), 'value': value})
    # Never initialize a different provider simply to obtain an empty snapshot.
    provider_id = (load_config().get('memory') or {}).get('provider', 'none')
    if provider_id not in ('none', None, '', 'holographic'):
        raise ValueError('Memory provider has no qualified replication adapter')
    if provider_id == 'holographic':
        from hermes_memory_bridge import _holographic_provider
        provider = _holographic_provider()
        provider.initialize(session_id='assistant-device-replica')
        try:
            facts = decode(provider.handle_tool_call('fact_store', {'action': 'list', 'limit': MAX_ITEMS + 1})).get('facts')
            if not isinstance(facts, list) or len(facts) >= MAX_ITEMS:
                raise ValueError('Complete bounded memory export unavailable')
            for fact in facts:
                value = {'kind': 'memory', 'provider': 'hermes.holographic', 'profile': profile, 'text': fact['content']}
                result.append({'key': key(value), 'value': value})
        finally:
            provider.shutdown()
    clear_skills_cache()
    root = get_hermes_home() / 'skills'
    for skill in _skill_catalog(skip_disabled=True, include_hidden=True):
        path = Path(skill['path'])
        # Installed/bundled/external package skills stay with their package.
        if not path.resolve().is_relative_to(root.resolve()) or skill['name'].startswith('replica-'):
            continue
        content = text_file(path, root)
        frontmatter = _safe_frontmatter(content=content)
        tag = portability(frontmatter, device_id)
        files = None
        if tag['kind'] == 'portable':
            files = {'SKILL.md': content}
            for child in sorted(path.parent.rglob('*')):
                if child.is_dir() and not child.is_symlink(): continue
                relative = child.relative_to(path.parent).as_posix()
                if relative == 'SKILL.md': continue
                if (not re.fullmatch(r'(scripts|references|templates|assets)/[a-zA-Z0-9_./-]+', relative)
                        or any(p in ('', '.', '..') for p in relative.split('/'))):
                    raise ValueError('Portable skill contains unsupported files')
                files[relative] = text_file(child, path.parent)
                if len(files) > 64: raise ValueError('Portable skill exceeds package budget')
        value = {'kind': 'skill', 'profile': profile, 'name': skill['name'], 'portability': tag, 'files': files}
        # Device-scoped keys prevent unrelated same-name skills from colliding.
        result.append({'key': key(value) + ':' + device_id, 'value': value})
    return result


def apply_profile(profile, values, removals):
    from tools.memory_tool import load_on_disk_store
    from tools.skill_manager_tool import skill_manage
    store = load_on_disk_store()
    for target in ('memory', 'user'):
        deleted = [v['text'] for v in removals if v['kind'] == target and (target == 'user' or v['provider'] == 'hermes.curated')]
        current = store.user_entries if target == 'user' else store.memory_entries
        for text in sorted(set(deleted) & set(current)):
            if not store.remove(target, text, matched_entry=text).get('success'): raise ValueError('Hermes did not confirm deletion')
        entries = [v['text'] for v in values if v['kind'] == target and (target == 'user' or v['provider'] == 'hermes.curated')]
        # Add only through Hermes, respecting its scanners, budget and file lock.
        # Retained history/tombstones are audit, never injected into prompts.
        for text in sorted(set(entries)):
            result = store.add(target, text)
            if not result.get('success'): raise ValueError('Hermes curated memory needs reconciliation')
    facts = [v['text'] for v in values if v['kind'] == 'memory' and v['provider'] == 'hermes.holographic']
    deleted_facts = {v['text'] for v in removals if v['kind'] == 'memory' and v['provider'] == 'hermes.holographic'}
    if facts or deleted_facts:
        from hermes_cli.config import load_config
        if (load_config().get('memory') or {}).get('provider') != 'holographic':
            raise ValueError('Destination memory provider differs')
        from hermes_memory_bridge import _holographic_provider
        provider = _holographic_provider()
        provider.initialize(session_id='assistant-device-replica')
        try:
            current = decode(provider.handle_tool_call('fact_store', {'action': 'list', 'limit': MAX_ITEMS + 1}))['facts']
            if len(current) >= MAX_ITEMS: raise ValueError('Complete memory export unavailable')
            existing = {f['content'] for f in current}
            for fact in current:
                if fact['content'] in deleted_facts and fact['content'] not in facts:
                    result = decode(provider.handle_tool_call('fact_store', {'action': 'remove', 'fact_id': fact['fact_id']}))
                    if not result.get('removed'): raise ValueError('Hermes did not confirm deletion')
            for text in sorted(set(facts) - existing):
                result = decode(provider.handle_tool_call('fact_store', {'action': 'add', 'content': text}))
                if not isinstance(result.get('fact_id'), int): raise ValueError('Hermes did not confirm memory import')
        finally:
            provider.shutdown()
    # Content-derived names preserve colliding local skills without overwriting them.
    from hermes_constants import get_hermes_home
    for value in values:
        if value['kind'] != 'skill' or value['portability']['kind'] != 'portable' or not value['files']: continue
        files = value['files']
        digest = hashlib.sha256(json.dumps(files, sort_keys=True).encode()).hexdigest()[:24]
        name = 'replica-' + digest
        root = get_hermes_home() / 'skills' / name
        if root.exists():
            if any(text_file(root / path, root) != content for path, content in files.items()):
                raise ValueError('Imported skill changed locally; original preserved')
            continue
        operations = [{'action': 'create', 'name': name, 'content': files['SKILL.md']}]
        operations += [{'action': 'write_file', 'name': name, 'file_path': path, 'file_content': content}
                       for path, content in sorted(files.items()) if path != 'SKILL.md']
        result = decode(skill_manage(action='create', name=name, operations=operations))
        if not result.get('success'): raise ValueError('Hermes did not confirm skill import')


def handle(request):
    qualify()
    from hermes_cli.profiles import list_profile_names
    from hermes_cli.web_server_profiles import _profile_scope
    if request['kind'] == 'capture':
        result = []
        for profile in list_profile_names():
            with _profile_scope(profile): result += snapshot_profile(profile, request['deviceId'])
        if len(result) > MAX_ITEMS or len(json.dumps(result).encode()) > MAX_BYTES:
            raise ValueError('Replica budget exceeded; nothing truncated')
        return {'records': result}
    if request['kind'] != 'apply' or not isinstance(request.get('values'), list):
        raise ValueError('Invalid replication request')
    values = request['values']
    removals = request.get('removals') or []
    profiles = set(list_profile_names())
    for profile in sorted({v['profile'] for v in values + removals}):
        if profile not in profiles: raise ValueError('Create matching Hermes profile before hosting; replica retained')
        with _profile_scope(profile): apply_profile(profile, [v for v in values if v['profile'] == profile], [v for v in removals if v['profile'] == profile])
    return {'applied': True}


if __name__ == '__main__':
    try:
        raw = sys.stdin.read(MAX_BYTES + 1)
        if len(raw.encode()) > MAX_BYTES: raise ValueError('Request too large')
        print(json.dumps(handle(json.loads(raw)), separators=(',', ':')))
    except Exception:
        sys.stderr.write('Hermes replication unavailable; retained replica requires reconciliation.\n')
        raise SystemExit(1)
