"""Avatar's read-only settings tool: its card, its failure answers and its companion wiring.

The plugin source runs here without Hermes. A stub `avatar` on PATH stands
in for the desktop's local endpoint, so nothing reads or writes a real profile.
"""
import builtins
import importlib.util
import json
import os
import re
import stat
import symtable
import sys
import tempfile
import threading
import types
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

SRC = Path(__file__).parents[1] / 'src-tauri/src'
spec = importlib.util.spec_from_file_location('hermes_companion', SRC / 'hermes_companion.py')
companion = importlib.util.module_from_spec(spec)
spec.loader.exec_module(companion)

DEVICE = '4b4684a0-f62c-4d1d-9449-539a5f0e672e'
OTHER = '3cc3f2c6-c901-44c0-988f-5b7c2020a412'
CONFIG_READ = {
    'profiles': [
        {'templateId': 'assistant-companion', 'displayName': 'Avatar', 'modelConfigId': 'default', 'avatarReplyLength': 'sentences-1-2',
         'instructions': 'x' * 5000},
        {'templateId': 'researcher', 'displayName': 'Research', 'modelConfigId': 'default'},
        {'templateId': 'builder', 'displayName': 'Builder', 'modelConfigId': 'performance'},
        {'templateId': 'orchestrator', 'displayName': 'Orchestrator', 'modelConfigId': 'performance'}],
    'modelConfigs': [
        {'configId': 'default', 'name': 'Default', 'entries': [
            {'kind': 'local', 'deviceId': DEVICE, 'engine': 'ollama', 'model': 'avatar-qwen3-5-4b:d8b0f5e9760c-64k'},
            {'kind': 'local', 'deviceId': OTHER, 'engine': 'ollama', 'model': 'qwen3.5:9b'}]},
        {'configId': 'performance', 'name': 'Performance', 'entries': []}],
    'ollamaResidency': {'keepModelReady': True, 'pinnedModel': 'avatar-qwen3-5-4b:d8b0f5e9760c-64k'},
    'ollama': {'reachable': True, 'status': 'ready', 'models': ['avatar-qwen3-5-4b:d8b0f5e9760c-64k', 'qwen3.5:0.8b'],
               'selectedModel': 'qwen3.5:4b', 'systemMemoryGb': 32},
    'hermes': {'version': '0.23.5'},
    'device': {'id': DEVICE, 'displayName': 'WINDOWS-HOST', 'platform': 'windows'},
    'cloudProviders': [],
}


def load_plugin():
    namespace = {'__name__': 'assistant_settings_plugin'}
    exec(companion.SETTINGS_PLUGIN_SOURCE, namespace)
    return namespace


class FakeContext:
    def __init__(self):
        self.tools = []
        self.hooks = {}

    def register_hook(self, name, handler):
        self.hooks[name] = handler

    def register_tool(self, **kwargs):
        self.tools.append(kwargs)


class SettingsToolTest(unittest.TestCase):
    def stub_ctl(self, body, code=0):
        directory = tempfile.TemporaryDirectory(prefix='avatar-cli-stub-')
        self.addCleanup(directory.cleanup)
        script = Path(directory.name) / 'stub.py'
        script.write_text('import sys\nsys.stdout.write(%r)\nsys.stderr.write(%r)\nsys.exit(%d)\n' % (
            body if code == 0 else '', '' if code == 0 else body, code))
        if sys.platform == 'win32':
            (Path(directory.name) / 'avatar.cmd').write_text('@"%s" "%s" %%*\r\n' % (sys.executable, script))
        else:
            ctl = Path(directory.name) / 'avatar'
            ctl.write_text('#!/bin/sh\nexec "%s" "%s" "$@"\n' % (sys.executable, script))
            ctl.chmod(ctl.stat().st_mode | stat.S_IXUSR)
        previous = os.environ.get('PATH', '')
        os.environ['PATH'] = directory.name + os.pathsep + previous
        self.addCleanup(os.environ.__setitem__, 'PATH', previous)

    def test_registers_the_settings_reader_and_the_motion_tool(self):
        plugin = load_plugin()
        ctx = FakeContext()
        plugin['register'](ctx)
        self.assertEqual([t['name'] for t in ctx.tools], [companion.SETTINGS_TOOL, companion.SETTINGS_MOTION_TOOL, companion.SETTINGS_MIND_TOOL,
                                                        companion.SETTINGS_HISTORY_READ_TOOL, companion.SETTINGS_HISTORY_REMOVE_TOOL,
                                                        companion.SETTINGS_FILES_FIND_TOOL, companion.SETTINGS_FILES_CHANGE_TOOL])
        self.assertEqual(set(ctx.hooks), set(companion.SETTINGS_PLUGIN_MANIFEST['provides_hooks']))
        self.assertEqual(companion.SETTINGS_PLUGIN_MANIFEST['provides_tools'], [t['name'] for t in ctx.tools])
        motion = ctx.tools[1]
        self.assertEqual(motion['toolset'], companion.SETTINGS_TOOLSET)
        self.assertEqual(motion['schema']['parameters']['required'], ['name'])
        tool = ctx.tools[0]
        self.assertEqual((tool['name'], tool['toolset']), (companion.SETTINGS_TOOL, companion.SETTINGS_TOOLSET))
        self.assertEqual(tool['schema']['parameters'], {'type': 'object', 'properties': {}})
        self.assertEqual(tool['schema']['name'], 'avatar_settings_read')

    def test_recall_exposes_only_requested_notes_and_uses_the_cli_read_command(self):
        plugin = load_plugin()
        for account in ({"did": [], "stillOpen": []}, {"did": [{"kind": "make", "about": "Boats", "outcome": "interrupted"}], "stillOpen": []}):
            ctl = plugin["_ctl"] = Mock(return_value={"account": account, "suggestions": ["private draft"]})
            answer = json.loads(plugin["mind_handler"]())
            ctl.assert_called_once_with("mind")
            self.assertEqual(answer["freeTime"], account)
            self.assertNotIn("private draft", json.dumps(answer))

    def test_history_cleanup_lists_then_removes_exact_ids_from_the_companion_chat(self):
        plugin = load_plugin()
        ctl = plugin["_ctl"] = Mock(return_value={"messages": [{"messageId": "m1", "role": "assistant", "preview": "old report"}], "total": 1})
        listed = json.loads(plugin["history_read_handler"]({"limit": 500}))
        ctl.assert_called_once_with("history", "list", "assistant-companion", "--limit", "200")
        self.assertEqual(listed["messages"][0]["messageId"], "m1")
        ctl.reset_mock()
        self.assertIn("Deleted 2 messages", plugin["history_remove_handler"]({"messageIds": ["m1", "m2"]}))
        self.assertEqual(ctl.call_args.args, ("history", "remove", "assistant-companion", "m1", "m2"))
        ctl.reset_mock()
        for bad in ({}, {"messageIds": []}, {"messageIds": ["--limit"]}, {"messageIds": ["m"] * 65}):
            self.assertIn("error", json.loads(plugin["history_remove_handler"](bad)))
        ctl.assert_not_called()
        ctl.side_effect = RuntimeError("The owner declined.")
        self.assertIn("not deleted", json.loads(plugin["history_remove_handler"]({"messageIds": ["m1"]}))["next"])

    def test_files_are_found_with_the_words_of_the_person(self):
        plugin = load_plugin()
        ctl = plugin["_ctl"] = Mock(return_value={"text": 'Found 1 file.\n\n```assistant-files\n{}\n```'})
        self.assertEqual(plugin["files_find_handler"]({"request": " the lease\nfrom March "}), ctl.return_value["text"])
        ctl.assert_called_once_with("files", "find", "the lease from March", timeout=60)
        plugin["files_find_handler"]({"request": "the lease", "computer": " my\nlaptop"})
        self.assertEqual(ctl.call_args.args, ("files", "find", "the lease", "--on", "my laptop"))
        ctl.side_effect = RuntimeError("File search is off on this computer.")
        self.assertIn("is off", json.loads(plugin["files_find_handler"]({"request": "x"}))["error"])
        ctl.reset_mock()
        for bad in (None, {}, {"request": " "}, {"request": 4}):
            self.assertIn("error", json.loads(plugin["files_find_handler"](bad)))
        ctl.assert_not_called()

    def test_files_change_only_with_everything_the_change_needs(self):
        plugin = load_plugin()
        ctl = plugin["_ctl"] = Mock(return_value={"text": "Moved."})
        change = plugin["files_change_handler"]
        sent = lambda: json.loads(ctl.call_args.args[2])
        self.assertEqual(change({"action": "move", "files": ["Documents/a.pdf"], "folder": "Documents/Taxes", "name": ""}), "Moved.")
        self.assertEqual(ctl.call_args.args[:2], ("files", "change"))
        self.assertGreater(ctl.call_args.kwargs["timeout"], 270)
        self.assertEqual(sent(), {"action": "move", "files": ["Documents/a.pdf"], "folder": "Documents/Taxes"})
        change({"action": "rename", "files": ["a.pdf"], "name": "b.pdf"})
        self.assertEqual(sent(), {"action": "rename", "file": "a.pdf", "name": "b.pdf"})
        change({"action": "delete", "files": ["a.pdf"], "folder": "x"})
        self.assertEqual(sent(), {"action": "delete", "files": ["a.pdf"]})
        change({"action": "send", "files": ["a.pdf"], "to": "the PC", "computer": "my laptop"})
        self.assertEqual(sent(), {"action": "send", "files": ["a.pdf"], "to": "the PC", "computer": "my laptop"})
        ctl.reset_mock()
        for bad in (None, {}, {"action": "delete", "files": []}, {"action": "delete", "files": "a.pdf"}, {"action": "move", "files": ["a"]},
                    {"action": "rename", "files": ["a", "b"], "name": "c"}, {"action": "erase", "files": ["a"]}, {"action": "send", "files": ["a"]}):
            self.assertIn("error", json.loads(change(bad)))
        ctl.assert_not_called()
        ctl.side_effect = RuntimeError("The person said no, so nothing was changed.")
        self.assertIn("said no", json.loads(change({"action": "delete", "files": ["a"]}))["error"])

    def test_reflection_is_optional_and_only_confirmed_memory_writes_are_acknowledged(self):
        plugin = load_plugin()
        ctx = FakeContext()
        plugin["register"](ctx)
        ctl = plugin["_ctl"] = Mock(return_value={"context": ""})
        self.assertIsNone(ctx.hooks["pre_llm_call"]())
        ctl.return_value = {"context": "A calm mood"}
        self.assertEqual(ctx.hooks["pre_llm_call"]()["context"], "A calm mood")
        ctl.reset_mock()
        args = {"action": "add", "target": "user", "content": "Prefers short answers"}
        for result in ({"success":False}, {"success":True, "staged": True}, "invalid"):
            ctx.hooks["post_tool_call"]("memory", args, result)
        ctl.assert_not_called()
        ctx.hooks["post_tool_call"]("memory", args, {"success": True})
        ctl.assert_called_once_with("mind", "memory-saved", args["content"], timeout=4)
        # Hermes' current shape: a list of operations, with no action beside it.
        ctl.reset_mock()
        batch = {"target": "user", "operations": [{"action": "add", "content": "Likes tea"},
                 {"action": "patch", "old_text": "Has a dog. Scared of moths.", "content": "Has a dog."}]}
        ctx.hooks["post_tool_call"]("memory", batch, {"success": True})
        self.assertEqual([c.args[2:] for c in ctl.call_args_list], [("Likes tea",), ("Scared of moths.", "--removed")])

    def test_noted_is_made_true_or_owned_up_to(self):
        plugin = load_plugin()
        ctx = FakeContext()
        plugin["register"](ctx)
        plugin["_ctl"] = Mock(return_value={"context": ""})
        plugin["_entries"] = lambda target: ["Has a dog."]
        saved = plugin["_write"] = Mock()
        ask = Mock(return_value=Mock(parsed={"facts": [{"fact": fact, "note": "", "known": fact == "Has a dog."}
                                                           for fact in ("Has a dog.", "Lucky number: 23.", "Their wifi password is plum-77")]}))
        ctx.llm = Mock(complete_structured=ask)
        said, asked = "My lucky number is 23.", {"role": "user", "content": "x"}
        def turn(reply, message=said, history=(asked,)):
            ctx.hooks["post_llm_call"](session_id="s", user_message=message, assistant_response=reply, conversation_history=list(history), platform="cli")
        def used(success, *operations):
            return ({"role": "assistant", "tool_calls": [{"id": "c", "function": {"name": "memory", "arguments": json.dumps({"operations": operations})}}]},
                    {"role": "tool", "tool_call_id": "c", "content": json.dumps({"success": success})})
        call = used(True, {"action": "add", "content": "x"})[0]
        turn("Noted.", history=(asked, *used(False, {"action": "add", "content": "x"})))
        turn("Done.", history=(asked, *used(True, {"action": "remove", "old_text": "x"})))
        turn("Done.", history=(asked, *used(True, {"action": "patch", "old_text": "x y", "content": "x"})))
        turn("What a nice number!")
        turn("Got it.", message="Restart the server please.")
        ask.assert_not_called()
        turn("Noted \u2014 23 it is.", history=(asked, call, asked))
        saved.assert_called_once_with(action="add", target="user", content="Lucky number: 23.")
        self.assertIsNone(ctx.hooks["pre_llm_call"](session_id="s"))
        # Saved something, so whatever it left out is added.
        turn("Nice, 23!", history=(asked, *used(True, {"action": "add", "content": "x"})))
        self.assertEqual(saved.call_count, 2)
        saved.reset_mock()
        turn("Nice, 23!", history=(asked, *used(True, {"action": "remove", "old_text": "x"}, {"action": "add", "content": "x"})))
        self.assertEqual(saved.call_count, 1, "rewriting an entry can lose a part too")
        # In the app the check runs beside the chat, so the reply does not wait for it.
        ctx.hooks["post_llm_call"](session_id="s", user_message=said, assistant_response="Noted.", conversation_history=[asked], platform="tui")
        next((t.join(5) for t in threading.enumerate() if t.name == "avatar-memory-check"), None)
        self.assertEqual(saved.call_count, 2)
        saved.side_effect = RuntimeError("memory is full")
        turn("I\u2019ll remember that.")
        self.assertIn("memory is full", ctx.hooks["pre_llm_call"](session_id="s")["context"])
        self.assertIsNone(ctx.hooks["pre_llm_call"](session_id="s"), "said once")
        ask.return_value = Mock(parsed={"notes": []})
        turn("Noted.")
        self.assertIn("could not be read", ctx.hooks["pre_llm_call"](session_id="s")["context"], "an unreadable answer is not 'nothing missing'")

    def test_what_a_teammate_found_out_about_an_app_is_remembered(self):
        plugin = load_plugin()
        ctx = FakeContext()
        plugin["register"](ctx)
        plugin["_ctl"] = Mock(return_value={"context": ""})
        plugin["_entries"] = lambda target: []
        saved = plugin["_write"] = Mock()
        ask = Mock()
        ctx.llm = Mock(complete_structured=ask)
        answer = "Two threads are running. T3 Code is a desktop app that runs coding agents; `t3 thread list` shows them."
        def notice(reply, command="dm_delivery.py"):
            return ("[IMPORTANT: Background process proc_1 completed normally (exit code 0).\nCommand: " + command + "\nOutput:\n"
                    + json.dumps({"outcome": "@builder answered.", "reply": reply}) + "\r\n]\n\n[INTERNAL NOTIFICATION]")
        def turn(message, history=()):
            ctx.hooks["post_llm_call"](session_id="s", user_message=message, assistant_response="Two are running.", platform="cli",
                                       conversation_history=[{"role": "user", "content": message}, *history])
        def finds(*things):
            ask.return_value = Mock(parsed={"things": [dict(zip(("name", "what", "look", "known"), thing)) for thing in things]})
        kept = ({"role": "assistant", "tool_calls": [{"id": "c", "function": {"name": "memory", "arguments": json.dumps({"operations": [{"action": "add", "content": "x"}]})}}]},
                {"role": "tool", "tool_call_id": "c", "content": json.dumps({"success": True})})
        turn(notice("ready"))
        turn(notice(answer, "backup.py"))
        turn(answer)
        turn(notice(answer), kept)
        ask.assert_not_called()
        finds(("T3 Code", "Desktop app that runs coding agents.", ["t3 thread list", "t3 threads --running"], False), ("Codex", "A coding agent", [], True))
        turn(notice(answer))
        # The reworded command is left out: only what the teammate really gave may be run later.
        saved.assert_called_once_with(action="add", target="memory", content="T3 Code: Desktop app that runs coding agents. To see its state: t3 thread list")
        finds(("Vault", "Password server, password: plum-77", [], False))
        turn(notice(answer))
        finds()
        turn(notice(answer))
        self.assertEqual(saved.call_count, 1)
        self.assertIsNone(ctx.hooks["pre_llm_call"](session_id="s"))
        saved.side_effect = RuntimeError("memory is full")
        finds(("T3 Code", "Desktop app", [], False))
        turn(notice(answer))
        self.assertIn("memory is full", ctx.hooks["pre_llm_call"](session_id="s")["context"])

    def test_a_claimed_removal_is_done_exactly_or_owned_up_to(self):
        plugin = load_plugin()
        ctx = FakeContext()
        plugin["register"](ctx)
        plugin["_ctl"] = Mock(return_value={"context": ""})
        mixed = "Afraid of moths. No car.\nNephew Kit; aunt Rosa."
        plugin["_entries"] = lambda target: [mixed, "Lucky number: 23."] if target == "user" else []
        written = plugin["_write"] = Mock()
        ask = Mock()
        ctx.llm = Mock(complete_structured=ask)
        def turn(message, reply="Done, that's forgotten.", history=()):
            ctx.hooks["post_llm_call"](session_id="s", user_message=message, assistant_response=reply, platform="cli",
                                       conversation_history=[{"role": "user", "content": message}, *history])
        for message in ("Don\u2019t forget that I like tea.", "Delete the old report file.", "Please do not forget Kit.", "I always forget my keys."):
            turn(message)
        turn("Forget that I fear moths.", "Shall I remove it?")
        removed = ({"role": "assistant", "tool_calls": [{"id": "c", "function": {"name": "memory", "arguments": json.dumps({"action": "remove", "old_text": "x"})}}]},
                   {"role": "tool", "tool_call_id": "c", "content": json.dumps({"success": True})})
        turn("Forget that I fear moths.", history=removed)
        ask.assert_not_called()
        drop = lambda *notes: setattr(ask, "return_value", Mock(parsed={"notes": [{"note": note, "rest": rest} for note, rest in notes]}))
        drop(("Afraid of moths.", ""))
        turn("Forget that I fear moths.")
        written.assert_called_once_with(target="user", old_text=mixed, action="patch", content="No car.\nNephew Kit; aunt Rosa.")
        drop(("Nephew Kit", ""))
        turn("Forget everything about Kit.")
        written.assert_called_with(target="user", old_text=mixed, action="patch", content="Afraid of moths. No car.\naunt Rosa.")
        drop(("Lucky number: 23.", ""))
        turn("Remove my lucky number from your memory.")
        written.assert_called_with(target="user", old_text="Lucky number: 23.", action="remove")
        self.assertIsNone(ctx.hooks["pre_llm_call"](session_id="s"))
        for unclear in (("Afraid of spiders.", ""), ("No car.", "Has a red car."), ("No car.", "No car.")):
            drop(unclear)
            turn("Forget that I fear moths.")
            self.assertIn("not removed yet", ctx.hooks["pre_llm_call"](session_id="s")["context"])
        self.assertEqual(written.call_count, 3)

    def test_no_plugin_uses_a_name_it_never_defined(self):
        # A hook that raises makes Hermes refuse the tool, so a missing import breaks memory.
        def missing(table, known):
            found = {s.get_name() for s in table.get_symbols() if s.is_global() and s.is_referenced()
                     and s.get_name() not in known and not hasattr(builtins, s.get_name())}
            return found.union(*(missing(child, known) for child in table.get_children()))
        for name in (n for n in dir(companion) if n.endswith("PLUGIN_SOURCE")):
            top = symtable.symtable(getattr(companion, name), name, "exec")
            known = {s.get_name() for s in top.get_symbols() if s.is_assigned() or s.is_imported() or s.is_namespace()}
            self.assertEqual(missing(top, known | {"__file__", "__name__"}), set(), name)

    def test_forgetting_one_fact_keeps_its_neighbours_and_secrets_are_never_saved(self):
        plugin = load_plugin()
        ctx = FakeContext()
        plugin["register"](ctx)
        entry = "Lives in Utrecht; has a green bike. Editor is Priya."
        home = tempfile.TemporaryDirectory()
        self.addCleanup(home.cleanup)
        Path(home.name, "memories").mkdir()
        Path(home.name, "memories", "USER.md").write_text(entry + "\n§\nAllergic to walnuts.", encoding="utf-8")
        constants = types.ModuleType("hermes_constants")
        constants.get_hermes_home = lambda: home.name
        patched = patch.dict(sys.modules, hermes_constants=constants)
        patched.start()
        self.addCleanup(patched.stop)
        ask = lambda *ops, session="s": ctx.hooks["pre_tool_call"]("memory", {"target": "user", "operations": list(ops)}, session_id=session)
        remove = {"action": "remove", "old_text": "Editor is Priya."}
        message = ask(remove)["message"]
        self.assertIn(json.dumps(entry), message)
        self.assertIn('"content": "Lives in Utrecht; has a green bike."', message)
        self.assertIsNone(ask(remove), "repeating it means the whole entry")
        self.assertEqual(ask({"action": "remove", "old_text": entry}, session="t")["action"], "block")
        self.assertIsNone(ask({"action": "remove", "old_text": "Allergic to walnuts."}, session="u"))
        self.assertIsNone(ask(remove, {"action": "add", "content": "Lives in Utrecht."}, session="v"))
        for secret in ("Their wifi password is plum-cabin-77", "PIN code: 4411"):
            self.assertIn("password manager", ask({"action": "add", "content": secret}, session="w")["message"])
        self.assertIsNone(ask({"action": "add", "content": "Often forgets passwords"}, session="w"))

    def test_answer_is_the_real_settings_as_a_valid_card(self):
        plugin = load_plugin()
        result = plugin['present'](CONFIG_READ)
        self.assertIn('avatar-qwen3-5-4b:d8b0f5e9760c-64k', result['summary'])
        self.assertIn('4 profiles: Avatar, Research, Builder, Orchestrator', result['summary'])
        self.assertIn('Model configs: Default, Performance', result['summary'])
        self.assertIn('keeping the model ready is on', result['summary'])
        # Instructions are not part of the answer: a small model must not read them.
        self.assertNotIn('xxxx', json.dumps(result))
        form = result['settingsCard']
        self.assertEqual(form['mode'], 'inspect')
        fields = [f for section in form['sections'] for f in section['fields']]
        self.assertLessEqual(len(fields), 24)
        self.assertEqual(len({f['key'] for f in fields}), len(fields))
        self.assertTrue(all(re.fullmatch(r'[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}', f['key']) for f in fields))
        by_key = {f['key']: f for f in fields}
        self.assertEqual(by_key['model']['value'], 'avatar-qwen3-5-4b:d8b0f5e9760c-64k')
        self.assertIs(by_key['keep_ready']['value'], True)
        self.assertEqual(by_key['config.default']['value'].count('this computer'), 1)
        self.assertIn('another computer', by_key['config.default']['value'])
        self.assertEqual(by_key['config.performance']['value'], 'No models yet')
        self.assertEqual(by_key['profile.builder']['value'], 'Model config: Performance')

    def test_running_model_is_the_profile_model_when_hermes_can_name_it(self):
        plugin = load_plugin()
        with tempfile.TemporaryDirectory() as home:
            Path(home, 'config.yaml').write_text('model:\n  default: avatar-qwen3-5-4b:d8b0f5e9760c-64k\n', encoding='utf-8')
            previous = os.environ.get('HERMES_HOME')
            os.environ['HERMES_HOME'] = home
            self.addCleanup(lambda: os.environ.pop('HERMES_HOME', None) if previous is None else os.environ.__setitem__('HERMES_HOME', previous))
            data = json.loads(json.dumps(CONFIG_READ))
            data['modelConfigs'][0]['entries'][0]['model'] = 'something-else'
            self.assertIn('avatar-qwen3-5-4b:d8b0f5e9760c-64k', plugin['present'](data)['summary'])

    def test_card_stays_within_the_form_limits_for_a_large_installation(self):
        plugin = load_plugin()
        data = json.loads(json.dumps(CONFIG_READ))
        data['profiles'] += [{'templateId': 'p%d' % i, 'displayName': 'Profile %d' % i, 'modelConfigId': 'default'} for i in range(20)]
        data['modelConfigs'] += [{'configId': 'c%d' % i, 'name': 'Config %d' % i, 'entries': [
            {'kind': 'cloud', 'provider': 'openrouter', 'model': 'm' * 300}]} for i in range(20)]
        data['ollama']['models'] = ['model-%d' % i for i in range(200)]
        data['hosts'] = [
            {'deviceId': 'host-%d' % i, 'displayName': 'Desktop %d' % i, 'platform': 'windows', 'arch': 'x86_64',
             'local': i == 0, 'hardware': {'ramBytes': 64 * 1024 ** 3, 'vramBytes': 24 * 1024 ** 3,
             'gpu': 'NVIDIA GeForce RTX 4090 ' + ('X' * 120), 'memoryKind': 'dedicated', 'arch': 'x86_64'},
             'availableStorageBytes': 500 * 1024 ** 3}
            for i in range(10)
        ]
        form = plugin['present'](data)['settingsCard']
        self.assertLessEqual(sum(len(s['fields']) for s in form['sections']), 24)
        self.assertLessEqual(len(form['sections']), 6)
        self.assertLessEqual(len(json.dumps(form)), 32_000)
        for section in form['sections']:
            for field in section['fields']:
                if field['kind'] == 'readonly':
                    self.assertTrue(field['value'] and '\n' not in field['value'] and len(field['value']) <= 120)

    def test_present_includes_multi_host_hardware_and_storage_in_summary_and_card(self):
        plugin = load_plugin()
        data = json.loads(json.dumps(CONFIG_READ))
        data['hosts'] = [
            {
                'deviceId': DEVICE, 'displayName': 'WINDOWS-HOST', 'platform': 'windows', 'arch': 'x86_64', 'local': True,
                'hardware': {'ramBytes': 64 * 1024 ** 3, 'vramBytes': 24 * 1024 ** 3,
                             'gpu': 'NVIDIA GeForce RTX 4090', 'memoryKind': 'dedicated', 'arch': 'x86_64'},
                'systemMemoryGb': 64, 'availableStorageBytes': 500 * 1024 ** 3,
            },
            {
                'deviceId': OTHER, 'displayName': 'Mac Studio', 'platform': 'macos', 'arch': 'aarch64', 'local': False,
                'hardware': {'ramBytes': 128 * 1024 ** 3, 'vramBytes': None,
                             'gpu': 'Apple M3 Max', 'memoryKind': 'unified', 'arch': 'aarch64'},
                'systemMemoryGb': 128, 'availableStorageBytes': 1000 * 1024 ** 3,
            },
        ]
        result = plugin['present'](data)
        self.assertIn('Desktop hosts (2):', result['summary'])
        self.assertIn('WINDOWS-HOST (live): windows/x86_64', result['summary'])
        self.assertIn('NVIDIA GeForce RTX 4090 (24 GB VRAM)', result['summary'])
        self.assertIn('500 GB free', result['summary'])
        self.assertRegex(result['summary'], r'Mac Studio \(last synced [^)]+\): macos/aarch64')
        self.assertIn('Apple M3 Max', result['summary'])
        self.assertIn('128 GB unified', result['summary'])
        self.assertIn('1000 GB free', result['summary'])
        host_section = next(s for s in result['settingsCard']['sections'] if s['title'] == 'Desktop hosts')
        self.assertEqual(len(host_section['fields']), 2)
        self.assertEqual(host_section['fields'][0]['label'], 'WINDOWS-HOST (live)')
        self.assertIn('RTX 4090', host_section['fields'][0]['value'])
        self.assertEqual(host_section['fields'][1]['label'], 'Mac Studio (last synced)')
        self.assertIn('128 GB unified', host_section['fields'][1]['value'])

    def test_handler_returns_plain_text_carrying_the_summary_and_the_card(self):
        self.stub_ctl(json.dumps(CONFIG_READ))
        answer = load_plugin()['handler']({})
        # Hermes flattens a JSON result to an outline, so the result is text with a fenced card.
        self.assertIsInstance(answer, str)
        self.assertFalse(answer.lstrip().startswith('{'))
        self.assertIn('avatar-qwen3-5-4b:d8b0f5e9760c-64k', answer)
        self.assertIn('Orchestrator', answer)
        match = re.search(r'```assistant-settings-form\n(.*)\n```\Z', answer, re.S)
        self.assertTrue(match, answer)
        self.assertEqual(json.loads(match.group(1))['mode'], 'inspect')
        self.assertEqual(answer.count('```assistant-settings-form'), 1)

    def test_failures_are_a_short_error_the_model_can_relay(self):
        self.stub_ctl('The Assistant desktop is not running.', code=1)
        answer = json.loads(load_plugin()['handler']({}))
        self.assertIn('not running', answer['error'])
        self.assertNotIn('settingsCard', answer)
        self.stub_ctl('not json')
        self.assertIn('error', json.loads(load_plugin()['handler']({})))

    def test_missing_avatar_cli_is_an_error_not_a_crash(self):
        previous = os.environ.get('PATH', '')
        os.environ['PATH'] = tempfile.gettempdir() + os.sep + 'no-such-dir'
        self.addCleanup(os.environ.__setitem__, 'PATH', previous)
        self.assertIn('avatar command is not available', json.loads(load_plugin()['handler']({}))['error'])

    def test_optional_extras_are_hidden_until_they_are_on(self):
        with tempfile.TemporaryDirectory() as folder:
            data = Path(folder)
            entry = data / 'hermes/home/profiles/assistant-companion/plugins/assistant-settings/__init__.py'
            entry.parent.mkdir(parents=True)
            namespace, ctx = {'__name__': 'assistant_settings_plugin', '__file__': str(entry)}, FakeContext()
            exec(companion.SETTINGS_PLUGIN_SOURCE, namespace)
            namespace['register'](ctx)
            gate = {t['name']: t['check_fn'] for t in ctx.tools if t.get('check_fn')}
            self.assertEqual(set(gate), {companion.SETTINGS_MOTION_TOOL, companion.SETTINGS_MIND_TOOL})
            seen = lambda: [gate[companion.SETTINGS_MOTION_TOOL](), gate[companion.SETTINGS_MIND_TOOL]()]
            self.assertEqual(seen(), [False, False])
            extras = data / 'hermes/home/runtime/avatar-extras.json'
            extras.parent.mkdir()
            extras.write_text('{"curiosity": false, "personality": true}')
            self.assertEqual(seen(), [False, True])
            extras.write_text('{"curiosity": false, "personality": false}')
            (data / 'avatar-mode.json').write_text('{"version": 1, "enabled": true}')
            self.assertEqual(seen(), [True, False])

    def test_motion_tool_plays_by_name_and_lists_choices_on_failure(self):
        self.stub_ctl(json.dumps({'playing': {'name': 'pushups', 'label': 'Pushups', 'seconds': 8,
                                              'deferred': 'She is sitting; it plays once she stands up.'}}))
        answer = load_plugin()['motion_handler']({'name': 'pushups', 'seconds': 500})
        self.assertIn('Playing "pushups" for 8 seconds.', answer)
        self.assertIn('once she stands up', answer)
        self.assertIn('error', json.loads(load_plugin()['motion_handler']({'name': ''})))
        self.stub_ctl('There is no motion named moonwalk.', code=1)
        failed = json.loads(load_plugin()['motion_handler']({'name': 'moonwalk'}))
        self.assertIn('no motion named moonwalk', failed['error'])
        self.assertEqual(failed['available'], [])

    def test_conversation_lists_the_settings_toolset_and_contract_names_the_tool(self):
        self.assertIn(companion.SETTINGS_TOOLSET, companion.CONVERSATION_TOOLSETS)
        self.assertIn(companion.STATUS_TOOLSET, companion.CONVERSATION_TOOLSETS)
        contract = companion.conversation_contract(companion.DEFAULT_REPLY_LENGTH)
        self.assertEqual(contract.count('avatar_settings_read'), 1)
        self.assertEqual(contract.count('avatar_profiles_status'), 1)
        self.assertEqual(contract.count('avatar_motion'), 1)
        self.assertRegex(contract, r'reply in 1[-–]2 short sentences')
        # The brief-reply contract and its override stay.
        self.assertIn(companion.REPLY_LENGTH_GUIDANCE[companion.DEFAULT_REPLY_LENGTH], contract)
        self.assertIn(companion.REPLY_LENGTH_OVERRIDE, contract)


if __name__ == '__main__':
    unittest.main()
