"""Pure injected ACP lifecycle tests. No installed Hermes imports."""
import importlib.util
from pathlib import Path
import sys
from types import SimpleNamespace
import unittest


def load(name, file):
    spec = importlib.util.spec_from_file_location(name, Path(__file__).parents[1] / 'src-tauri/src' / file)
    mod = importlib.util.module_from_spec(spec)
    sys.modules[name] = mod
    spec.loader.exec_module(mod)
    return mod

life = load('lifecycle_fixture', 'hermes_acp_lifecycle.py')


class StockWindowsStdoutTransport:
    """Shape of acp.stdio._StdoutTransport: writes through sys.stdout at write time."""
    def __init__(self):
        self._is_closing = False

    def close(self):
        self._is_closing = True

    def is_closing(self):
        return self._is_closing

    def write(self, data):
        if self._is_closing:
            return
        sys.stdout.buffer.write(data)
        sys.stdout.buffer.flush()


class Stream:
    def __init__(self):
        import io
        self.buffer = io.BytesIO()

    def flush(self):
        pass


class WindowsAcpStdoutTests(unittest.TestCase):
    def bind(self, stdio, protocol):
        package = SimpleNamespace(stdio=stdio)
        saved = {name: sys.modules.get(name) for name in ('acp', 'acp.stdio')}
        sys.modules['acp'], sys.modules['acp.stdio'] = package, stdio
        try:
            life.bind_windows_acp_stdout(protocol)
        finally:
            for name, module in saved.items():
                if module is None:
                    sys.modules.pop(name, None)
                else:
                    sys.modules[name] = module

    def test_frames_keep_the_startup_stdout_after_a_plugin_rebinds_sys_stdout(self):
        protocol, stderr = Stream(), Stream()
        stdio = SimpleNamespace(_StdoutTransport=StockWindowsStdoutTransport)
        self.bind(stdio, protocol)
        previous = sys.stdout
        sys.stdout = stderr  # what importing tui_gateway.server does process-wide
        try:
            transport = stdio._StdoutTransport()
            transport.write(b'{"id":2}\n')
            transport.close()
            transport.write(b'{"id":3}\n')
        finally:
            sys.stdout = previous
        self.assertEqual(protocol.buffer.getvalue(), b'{"id":2}\n')
        self.assertEqual(stderr.buffer.getvalue(), b'')

    def test_a_transport_less_acp_stays_stock(self):
        stdio = SimpleNamespace()
        self.bind(stdio, Stream())
        self.assertFalse(hasattr(stdio, '_StdoutTransport'))


if __name__ == '__main__':
    unittest.main()
