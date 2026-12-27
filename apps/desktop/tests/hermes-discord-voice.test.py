"""Contract tests against Avatar's installed native Hermes Discord voice path.

No Discord network or physical call is simulated by these checks. The plugin
registration is exercised without the desktop flag, as in the messaging process.
"""
import importlib.util
import json
import os
from pathlib import Path
import sys
import tempfile
import types
import unittest
from unittest.mock import patch

SOURCE = os.environ['ASSISTANT_TEST_HERMES_SOURCE']
sys.path.insert(0, SOURCE)
import hermes_bootstrap
ROOT = Path(__file__).parents[1] / 'src-tauri/src'

def load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module

class DiscordVoiceContracts(unittest.TestCase):
    def test_messaging_process_registers_local_stt_without_desktop_capture_or_delegation(self):
        plugin = load('discord_plugin_source', ROOT / 'hermes_native_conversation.py')
        with tempfile.TemporaryDirectory() as folder:
            home = Path(folder)
            target = home / 'plugins/assistant-native-conversation/dashboard'
            target.mkdir(parents=True)
            (target / 'hermes_voice.py').write_bytes((ROOT / 'hermes_voice.py').read_bytes())
            (target / 'hermes_voice_stt.py').write_bytes((ROOT / 'hermes_voice_stt.py').read_bytes())
            from hermes_cli.plugins import PluginContext, PluginManager, PluginManifest
            manager = PluginManager(scope_key=str(home))
            ctx = PluginContext(PluginManifest(name='assistant-native-conversation', source='user', path=str(home)), manager)
            namespace = {}; exec(plugin.PLUGIN_ENTRY_SOURCE, namespace)
            with patch.dict(os.environ, HERMES_HOME=folder, ASSISTANT_HERMES_NATIVE_CONVERSATION_VERSION='0'), patch.dict(sys.modules):
                sys.modules.pop('_assistant_native_voice', None)
                namespace['register'](ctx)
                voice = sys.modules['_assistant_native_voice']
                self.assertEqual(voice._provider.name, 'avatar-parakeet')
                self.assertIsNone(voice._capture)
                # Existing native dispatcher resolves the plugin, not Nous/cloud.
                from agent.transcription_registry import get_provider
                self.assertIs(get_provider('avatar-parakeet'), voice._provider)

    def test_prepare_persists_local_stt_preserving_cloned_engine_and_unrelated_settings(self):
        voice = load('discord_voice_adapter', ROOT / 'hermes_voice.py')
        from hermes_constants import set_hermes_home_override, reset_hermes_home_override
        from hermes_cli.config import load_config, save_config
        from agent.transcription_registry import register_provider
        with tempfile.TemporaryDirectory() as folder:
            home = Path(folder); token = set_hermes_home_override(home)
            self.addCleanup(reset_hermes_home_override, token)
            voice.register(types.SimpleNamespace(register_transcription_provider=register_provider))
            models_root = home / 'speech-models'
            parakeet = models_root / 'sherpa-onnx-nemo-parakeet-unified-en-0.6b-int8-non-streaming'
            parakeet.mkdir(parents=True)
            for name in ('encoder.int8.onnx', 'encoder.int8.weights', 'decoder.int8.onnx', 'joiner.int8.onnx', 'tokens.txt'):
                (parakeet / name).touch()
            (models_root / 'silero-vad').mkdir(parents=True)
            (models_root / 'silero-vad' / 'silero_vad.onnx').touch()
            # Exercise the settings write against a prepared host without requiring
            # optional audio libraries or a device on the test machine.
            discord = types.ModuleType('discord')
            discord.opus = types.ModuleType('discord.opus')
            discord.opus.is_loaded = lambda: True
            find_spec = importlib.util.find_spec

            def dependency_spec(name, *args, **kwargs):
                if name in {'discord', 'nacl', 'davey', 'sherpa_onnx'}:
                    return importlib.machinery.ModuleSpec(name, loader=None)
                return find_spec(name, *args, **kwargs)

            stt_module = load('voice_stt_fixture', ROOT / 'hermes_voice_stt.py')
            with (
                patch.dict(sys.modules, {'discord': discord, 'discord.opus': discord.opus}),
                patch.object(importlib.util, 'find_spec', side_effect=dependency_spec),
                patch('shutil.which', return_value='ffmpeg'),
                patch.dict(os.environ, ASSISTANT_SPEECH_MODELS_ROOT=str(models_root)),
                patch.object(voice, '_voice_stt', return_value=stt_module),
                patch.object(voice._provider, 'is_available', return_value=True),
                patch.object(voice._provider, 'warm'),
            ):
                for engine in ('pocket', 'omnivoice'):
                    save_config({'tts': {'provider': engine, 'providers': {engine: {'type': 'command', 'command': 'existing-provider {output_path}'}}}, 'stt': {'provider': 'nous'}, 'keep_me': 7}, merge_existing=True)
                    before = voice.discord_control({'action':'status'})
                    self.assertFalse(before['prepared'])
                    result = voice.discord_control({'action':'prepare'})
                    self.assertTrue(result['prepared'], result['issues'])
                    saved = load_config()
                    self.assertEqual(saved['stt']['provider'], 'avatar-parakeet')
                    self.assertEqual(saved['tts']['provider'], engine)
                    self.assertEqual(saved['keep_me'], 7)
                save_config({'tts': {'provider': 'pocket', 'providers': {'pocket': {'type': None, 'command': None}}}}, merge_existing=True)
                with self.assertRaisesRegex(ValueError, 'Prepare OmniVoice or Pocket'): voice.discord_control({'action':'prepare'})
                with patch.object(voice._provider, 'is_available', return_value=False):
                    with self.assertRaises(ValueError): voice.discord_control({'action':'prepare'})
                for body in ({'action':'join'}, {'action':'prepare','command':'anything'}):
                    with self.assertRaises(ValueError): voice.discord_control(body)

if __name__ == '__main__': unittest.main()
