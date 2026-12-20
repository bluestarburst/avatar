"""Test bridge to this computer's Hermes profile operations.

Loads the desktop's own `hermes_models.manage_profiles` (the function the Tauri
command calls) against the Hermes runtime given on the command line, with
HERMES_HOME pointing at a throwaway directory. Each stdin line is
`{"id": n, "params": {...}}`; each stdout line is `{"id": n, "result": ...}` or
`{"id": n, "error": "..."}`. Hermes prints to stdout, so the protocol channel is
a separate handle and stdout is redirected to stderr while an operation runs.

argv: <desktop src-tauri/src directory> <hermes release directory>
"""
import asyncio
import json
import os
import sys
import types

SRC, RELEASE = sys.argv[1], sys.argv[2]
sys.path.insert(0, RELEASE)
channel = sys.stdout
sys.stdout = sys.stderr


def load(name, file):
    module = types.ModuleType(name)
    module.__file__ = os.path.join(SRC, file)
    sys.modules[name] = module
    with open(module.__file__, encoding='utf-8') as source:
        exec(compile(source.read(), module.__file__, 'exec'), module.__dict__)
    return module


load('hermes_persona_control', 'hermes_persona_control.py')
companion = load('hermes_companion', 'hermes_companion.py')
models = load('hermes_models', 'hermes_models.py')
loop = asyncio.new_event_loop()
asyncio.set_event_loop(loop)
channel.write(json.dumps({'ready': True}) + '\n')
channel.flush()



async def handle(params):
    # What setup and the native Avatar-mode preference do around profile editing.
    if params['operation'] == 'test_provision_avatar':
        from hermes_cli.profiles import create_profile
        home = create_profile(companion.PROFILE, no_alias=True, no_skills=True, description='Assistant conversation')
        (home / 'SOUL.md').write_text(companion.builtin_persona(params['avatarMode']), encoding='utf-8')
        return {'status': 'ok'}
    if params['operation'] == 'test_avatar_mode':
        os.environ['ASSISTANT_AVATAR_MODE'] = '1' if params['avatarMode'] else '0'
        return {'status': 'ok'}
    return await models.manage_profiles(params, False)


for line in sys.stdin:
    request = json.loads(line)
    try:
        response = {'id': request['id'], 'result': loop.run_until_complete(handle(request['params']))}
    except Exception as error:  # reported to the test, which decides what it means
        response = {'id': request['id'], 'error': f'{type(error).__name__}: {error}'}
    channel.write(json.dumps(response, default=str) + '\n')
    channel.flush()
