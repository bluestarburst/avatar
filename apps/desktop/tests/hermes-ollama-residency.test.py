"""The same Hermes request observes local residency changes without a restart."""
import importlib.util
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

source = Path(__file__).parents[1] / 'src-tauri/src/hermes_ollama_residency.py'
spec = importlib.util.spec_from_file_location('hermes_ollama_residency', source)
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class OllamaResidency(unittest.TestCase):
    def test_hermes_requests_follow_the_device_setting(self):
        with tempfile.TemporaryDirectory() as directory:
            preference = Path(directory) / 'ollama-residency.json'
            local_url = 'http://127.0.0.1:11434'
            with patch.dict(os.environ, {
                'ASSISTANT_OLLAMA_LOCAL_ENDPOINT': local_url,
                'ASSISTANT_OLLAMA_RESIDENCY': str(preference),
                'ASSISTANT_OLLAMA_IDLE_SECONDS': '600',
            }):
                original = {'extra_body': {'reasoning_effort': 'none'}}
                def request(model='avatar-model', base_url=f'{local_url}/v1'):
                    result = module.ollama_residency(original, model, base_url, 'chat_completions')
                    return result['request']['extra_body'] if result else None

                self.assertEqual(request(), {'reasoning_effort': 'none', 'keep_alive': 600})
                preference.write_text(json.dumps({'enabled': True, 'model': 'avatar-model'}))
                self.assertEqual(request(), {'reasoning_effort': 'none', 'keep_alive': -1})
                self.assertEqual(request(model='other-model')['keep_alive'], 600)
                self.assertIsNone(request(base_url='https://remote-provider.example/v1'))
                self.assertIsNone(request(base_url='http://127.0.0.1:8080/v1'))
                preference.write_text(json.dumps({'enabled': False, 'model': 'avatar-model'}))
                self.assertEqual(request()['keep_alive'], 600)


if __name__ == '__main__':
    unittest.main()
