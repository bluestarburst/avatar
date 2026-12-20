"""Model inheritance through real Hermes profile configuration APIs.

Disposable homes only; no inference, provider credentials, or running app state.
Version qualification has separate contracts; this checks native assignment behavior.
"""
import asyncio
import json
import os
from pathlib import Path
import sys
import tempfile
import types
import unittest
from unittest.mock import patch

source = os.environ.get('ASSISTANT_TEST_HERMES_SOURCE')
if not source:
    raise RuntimeError('Set ASSISTANT_TEST_HERMES_SOURCE to the installed Hermes source')
sys.path.insert(0, source)
sys.path.insert(0, str(Path(__file__).parents[1] / 'src-tauri/src'))


class NativeInheritance(unittest.TestCase):
    def test_profile_changes_update_inherited_auxiliaries_and_preserve_explicit_overrides(self):
        with tempfile.TemporaryDirectory(prefix='assistant-model-inheritance-') as directory:
            home = Path(directory) / 'hermes'
            home.mkdir()
            (home / 'config.yaml').write_text('model:\n  provider: ollama\n  default: worker-one\nplatform_toolsets:\n  acp: [terminal, file, memory]\n')
            with patch.dict(os.environ, HERMES_HOME=str(home), ASSISTANT_HERMES_ROOT=str(home)):
                from hermes_constants import set_hermes_home_override, reset_hermes_home_override
                token = set_hermes_home_override(home)
                try:
                    from hermes_cli.profiles import create_profile
                    import hermes_yaml as yaml
                    import hermes_models as models
                    create_profile('assistant-companion', clone_from='default', clone_config=True, no_alias=True)
                    bridge = models.ModelsBridge(types.SimpleNamespace(tasks=set(), offers={}, runtime={'attached': {}}))
                    worker = models.model_ref('ollama', 'worker-one')
                    value = {'version': 2, 'feature': 'hermes_bot_team_v1', 'enabled': False,
                             'assignments': {'conversation': models.model_ref('ollama', 'companion-one'),
                                             'workers': worker, 'planning': worker, 'vision': worker},
                             'modelInheritance': {'planning': True, 'vision': True},
                             'goalMaxTurns': 20, 'fallbacks': {}, 'automaticRemoteFallback': False}

                    def settings(profile):
                        path = home if profile == 'default' else home / 'profiles' / profile
                        return yaml.safe_load((path / 'config.yaml').read_text())

                    asyncio.run(bridge.apply_native(value))
                    self.assertEqual(settings('assistant-companion')['auxiliary']['vision']['model'], 'companion-one')
                    self.assertEqual(settings('default')['auxiliary']['vision']['model'], 'worker-one')
                    models.validate_configuration(value)
                    value['assignments']['workers'] = models.model_ref('ollama', 'worker-two')
                    asyncio.run(bridge.apply_native(value))
                    self.assertEqual(settings('default')['model']['default'], 'worker-two')
                    self.assertEqual(settings('default')['auxiliary']['goal_judge']['model'], 'worker-two')
                    self.assertEqual(settings('default')['auxiliary']['kanban_decomposer']['model'], 'worker-two')
                    self.assertEqual(settings('default')['auxiliary']['vision']['model'], 'worker-two')
                    self.assertEqual(settings('assistant-companion')['auxiliary']['vision']['model'], 'companion-one')
                    value['modelInheritance'] = {'planning': False, 'vision': False}
                    value['assignments']['planning'] = models.model_ref('ollama', 'custom-planner')
                    value['assignments']['vision'] = models.model_ref('ollama', 'custom-vision')
                    asyncio.run(bridge.apply_native(value))
                    value['assignments']['workers'] = models.model_ref('ollama', 'worker-three')
                    asyncio.run(bridge.apply_native(value))
                    self.assertEqual(settings('default')['auxiliary']['goal_judge']['model'], 'custom-planner')
                    self.assertEqual(settings('default')['auxiliary']['kanban_decomposer']['model'], 'custom-planner')
                    self.assertEqual(settings('default')['auxiliary']['vision']['model'], 'custom-vision')
                    self.assertEqual(settings('assistant-companion')['auxiliary']['vision']['model'], 'custom-vision')
                    self.assertEqual(json.loads(models.configuration_path().read_text())['modelInheritance'], {'planning': False, 'vision': False})
                finally:
                    reset_hermes_home_override(token)


if __name__ == '__main__':
    unittest.main()
