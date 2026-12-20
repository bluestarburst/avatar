"""Computer use is Hermes' own tool and driver; Assistant's plugin does not gate it."""
import importlib.util
import os
from pathlib import Path
import sys
import unittest
from unittest.mock import patch


SOURCE = os.environ.get("ASSISTANT_TEST_HERMES_SOURCE")
ADAPTER = Path(__file__).parents[1] / "src-tauri/src/hermes_native_conversation.py"


class ComputerUse(unittest.TestCase):
    def test_native_conversation_lets_hermes_run_computer_use(self):
        self.assertTrue(SOURCE, "ASSISTANT_TEST_HERMES_SOURCE")
        spec = importlib.util.spec_from_file_location("assistant_computer_use_plugin", ADAPTER)
        adapter = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(adapter)
        plugin = {}
        exec(adapter.PLUGIN_ENTRY_SOURCE, plugin)
        with patch.dict(os.environ, ASSISTANT_HERMES_NATIVE_CONVERSATION_VERSION="1"):
            self.assertIsNone(plugin["pre_tool_call"](tool_name="computer_use", session_id="human"))
            # The admission boundary for delegation is unchanged.
            self.assertEqual(plugin["pre_tool_call"](tool_name="delegate_task", session_id="human")["action"], "block")


if __name__ == "__main__":
    unittest.main()
