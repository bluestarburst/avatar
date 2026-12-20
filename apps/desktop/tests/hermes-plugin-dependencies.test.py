"""Assistant's Hermes plugins must not pin packages against Hermes' own pins.

Hermes resolves plugin `python_dependencies` together with its extras in one
uv workspace. One disagreeing pin fails the whole sync, so extras such as
`audio-io` (numpy, sounddevice) and `wake-sherpa` never install and every
Hermes voice path breaks. Run with the qualified Hermes source:
ASSISTANT_TEST_HERMES_SOURCE=<hermes-agent> python hermes-plugin-dependencies.test.py
"""
import os
from pathlib import Path
import re
import sys
import tempfile
import tomllib
import unittest

HERMES = Path(os.environ['ASSISTANT_TEST_HERMES_SOURCE']).resolve()
SOURCES = Path(__file__).parents[1] / 'src-tauri/src'
PIN = re.compile(r'^\s*([A-Za-z0-9_.\-]+)(?:\[[^\]]*\])?\s*==\s*([^;\s]+)')


def hermes_pins():
    project = tomllib.loads((HERMES / 'pyproject.toml').read_text(encoding='utf-8'))['project']
    groups = [project.get('dependencies', [])] + list(project.get('optional-dependencies', {}).values())
    pins = {}
    for requirement in (r for group in groups for r in group):
        match = PIN.match(requirement)
        if match:
            pins.setdefault(match[1].lower().replace('_', '-'), set()).add(match[2])
    return pins


class PluginDependencies(unittest.TestCase):
    def test_installed_plugins_agree_with_hermes_pins_and_voice_extras_exist(self):
        sys.path[:0] = [str(SOURCES), str(HERMES)]
        import hermes_yaml as yaml
        pins = hermes_pins()
        with tempfile.TemporaryDirectory(prefix='hermes-plugin-deps-') as temporary:
            home = Path(temporary).resolve()
            os.environ['HERMES_HOME'] = str(home)
            from hermes_native_conversation import install_plugin
            install_plugin(home, (SOURCES / 'hermes_native_conversation.py').read_text(encoding='utf-8'))
            manifests = list((home / 'plugins').glob('*/plugin.yaml'))
            self.assertTrue(manifests, 'The native conversation plugin must be installed')
            for manifest in manifests:
                for requirement in yaml.safe_load(manifest.read_text(encoding='utf-8')).get('python_dependencies') or []:
                    match = PIN.match(requirement)
                    if not match:
                        continue
                    name = match[1].lower().replace('_', '-')
                    self.assertTrue(name not in pins or pins[name] == {match[2]},
                        f'{manifest.parent.name} pins {requirement}; Hermes pins {name}=={sorted(pins.get(name, []))}')
        extras = tomllib.loads((HERMES / 'pyproject.toml').read_text(encoding='utf-8'))['project']['optional-dependencies']
        for extra in ('audio-io', 'discord', 'wake-sherpa'):
            self.assertIn(extra, extras, f'Startup syncs Hermes extra {extra!r}')
        self.assertTrue(any(PIN.match(r) and PIN.match(r)[1] == 'sherpa-onnx' for r in extras['wake-sherpa']),
            'Parakeet speech needs sherpa-onnx from wake-sherpa')


if __name__ == '__main__':
    unittest.main()
