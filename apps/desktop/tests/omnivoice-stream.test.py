"""Pocket streamed-frame protocol: framing, error frames, cancellation, and concurrency.

Runs the real stream_pocket() and stream() over a socketpair with a fake model, so no
Pocket weights or torch are needed. Needs numpy (the speech runtime has it): run with
the runtime python, or skip when it is absent.
"""
import importlib.util
from pathlib import Path
import json
import socket
import threading
import time
import unittest

try:
    import numpy as np
except ImportError:  # the protocol under test uses numpy for PCM conversion
    np = None

PROVIDER = Path(__file__).resolve().parents[1] / "src-tauri/src/omnivoice_provider.py"


def load_provider():
    spec = importlib.util.spec_from_file_location("omnivoice_provider_stream_test", PROVIDER)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)  # top level imports no model runtime
    return module


class FakeChunk:
    def __init__(self, values):
        self.values = values

    def detach(self):
        return self

    def cpu(self):
        return self

    def numpy(self):
        return np.array(self.values, dtype=np.float32)


class FakeModel:
    """Yields `count` chunks of `value`, honouring the stop event like TTSModel does."""

    sample_rate = 24000

    def __init__(self, count=3, value=0.5, fail_after=None, message="boom", delay=0.0):
        self.count = count
        self.value = value
        self.fail_after = fail_after
        self.message = message
        self.delay = delay
        self.yielded = 0

    def generate_audio_stream(self, prompt, text, stop=None):
        for index in range(self.count):
            if stop is not None and stop.is_set():
                return
            if self.fail_after is not None and index == self.fail_after:
                raise RuntimeError(self.message)
            if self.delay:
                time.sleep(self.delay)
            self.yielded += 1
            yield FakeChunk([self.value] * 480)


def consume_request(sock):
    """Read the client's request line, as serve() does, so closing never resets the client."""
    data = b""
    while not data.endswith(b"\n"):
        chunk = sock.recv(65536)
        if not chunk:
            break
        data += chunk
    return data


def read_kinds(sock, provider):
    """Every frame until the peer closes, for exact-sequence checks."""
    frames = []
    with sock.makefile("rb") as stream:
        while True:
            try:
                kind, body = provider.read_frame(stream)
            except RuntimeError:
                return frames
            frames.append((kind, body))


@unittest.skipIf(np is None, "numpy is required for PCM framing")
class StreamProtocolTests(unittest.TestCase):
    def setUp(self):
        self.provider = load_provider()
        self.original_connect = self.provider.connected_client
        self.local = threading.local()
        self.provider.connected_client = lambda python=None: self.local.client

    def tearDown(self):
        self.provider.connected_client = self.original_connect

    def scripted_server(self, *replies):
        """A fake helper: reads the client's request, sends the given bytes, then closes."""
        client, server = socket.socketpair()

        def run():
            try:
                consume_request(server)
                for reply in replies:
                    server.sendall(reply)
            finally:
                server.close()

        threading.Thread(target=run, daemon=True).start()
        self.local.client = client
        return client

    def serve_in_thread(self, model, text="hello"):
        """Run stream_pocket on the server end of a socketpair; returns (client, thread)."""
        client, server = socket.socketpair()
        done = threading.Event()

        def run():
            try:
                payload = json.loads(consume_request(server))
                self.provider.stream_pocket(model, None, payload, server)
            finally:
                server.close()
                done.set()

        worker = threading.Thread(target=run, daemon=True)
        worker.start()
        return client, worker

    def test_round_trip_yields_header_then_int16_pcm(self):
        model = FakeModel(count=3, value=0.5)
        client, worker = self.serve_in_thread(model)
        self.local.client = client
        frames = list(self.provider.stream({"text": "hello"}))
        worker.join(5)
        client.close()
        self.assertEqual(frames[0], ("header", {"sampleRate": 24000, "channels": 1, "sampleFormat": "s16le"}))
        pcm = b"".join(body for kind, body in frames[1:])
        samples = np.frombuffer(pcm, dtype="<i2")
        self.assertEqual(samples.size, 3 * 480)
        self.assertTrue((samples == 16383).all())  # 0.5 * 32767, truncated toward zero

    def test_samples_are_clipped_to_int16_range(self):
        client, worker = self.serve_in_thread(FakeModel(count=1, value=2.0))
        client.sendall(b'{"text": "hello"}\n')
        pcm = b"".join(body for kind, body in read_kinds_after_header(client, self.provider))
        worker.join(5)
        client.close()
        self.assertTrue((np.frombuffer(pcm, dtype="<i2") == 32767).all())

    def test_end_frame_is_the_only_terminal_frame_on_success(self):
        client, worker = self.serve_in_thread(FakeModel(count=2))
        client.sendall(b'{"text": "hello"}\n')
        frames = read_kinds(client, self.provider)
        worker.join(5)
        client.close()
        kinds = [kind for kind, _ in frames]
        self.assertEqual(kinds, [b"H", b"P", b"P", b"E"])
        self.assertEqual(json.loads(frames[-1][1]), {"samples": 960})

    def test_error_mid_stream_sends_x_frame_and_nothing_after(self):
        client, worker = self.serve_in_thread(FakeModel(count=5, fail_after=1, message="engine broke"))
        client.sendall(b'{"text": "hello"}\n')
        frames = read_kinds(client, self.provider)
        worker.join(5)
        client.close()
        kinds = [kind for kind, _ in frames]
        self.assertEqual(kinds, [b"H", b"P", b"X"])
        self.assertEqual(frames[-1][1], b"engine broke")

    def test_client_sees_engine_error_as_runtime_error(self):
        client, worker = self.serve_in_thread(FakeModel(count=5, fail_after=0, message="engine broke"))
        self.local.client = client
        with self.assertRaisesRegex(RuntimeError, "engine broke"):
            list(self.provider.stream({"text": "hello"}))
        worker.join(5)
        client.close()

    def test_silent_result_is_an_error_not_an_empty_success(self):
        client, worker = self.serve_in_thread(FakeModel(count=0))
        client.sendall(b'{"text": "hello"}\n')
        frames = read_kinds(client, self.provider)
        worker.join(5)
        client.close()
        self.assertEqual([kind for kind, _ in frames], [b"H", b"X"])
        self.assertIn(b"no audio", frames[-1][1])

    def test_over_long_text_is_refused_before_any_audio(self):
        client, worker = self.serve_in_thread(FakeModel())
        client.sendall(json.dumps({"text": "x" * 801}).encode() + b"\n")
        frames = read_kinds(client, self.provider)
        worker.join(5)
        client.close()
        self.assertEqual([kind for kind, _ in frames], [b"X"])

    def test_refusal_line_from_the_helper_raises_with_its_message(self):
        client = self.scripted_server(json.dumps({"error": "Unknown Pocket language in this voice install."}).encode() + b"\n")
        with self.assertRaisesRegex(RuntimeError, "Unknown Pocket language"):
            list(self.provider.stream({"text": "hello"}))
        client.close()

    def test_stream_that_ends_without_a_terminal_frame_raises(self):
        client = self.scripted_server(self.provider.FRAME.pack(b"H", 2) + b"{}")
        with self.assertRaisesRegex(RuntimeError, "ended early"):
            list(self.provider.stream({"text": "hello"}))
        client.close()

    def test_unknown_frame_kind_is_rejected(self):
        client = self.scripted_server(self.provider.FRAME.pack(b"Z", 0))
        with self.assertRaisesRegex(RuntimeError, "unknown frame"):
            list(self.provider.stream({"text": "hello"}))
        client.close()

    def test_oversized_frame_is_rejected_before_allocation(self):
        client = self.scripted_server(self.provider.FRAME.pack(b"P", self.provider.MAX_FRAME_BYTES + 1))
        with self.assertRaisesRegex(RuntimeError, "oversized"):
            list(self.provider.stream({"text": "hello"}))
        client.close()

    def test_client_disconnect_cancels_generation(self):
        model = FakeModel(count=500, delay=0.002)
        client, worker = self.serve_in_thread(model)
        self.local.client = client
        generator = self.provider.stream({"text": "hello"})
        self.assertEqual(next(generator)[0], "header")
        self.assertEqual(next(generator)[0], "pcm")
        generator.close()  # closes the socket, as an abandoned speech sentence does
        worker.join(5)
        self.assertFalse(worker.is_alive(), "server kept generating after the client left")
        self.assertLess(model.yielded, 500)

    def test_concurrent_streams_keep_their_own_audio(self):
        results = {}
        errors = []

        def one(value):
            model = FakeModel(count=4, value=value)
            client, worker = self.serve_in_thread(model)
            self.local.client = client
            try:
                pcm = b"".join(body for kind, body in self.provider.stream({"text": str(value)}) if kind == "pcm")
                results[value] = set(np.frombuffer(pcm, dtype="<i2").tolist())
            except Exception as error:  # surfaced in the assertion below
                errors.append(error)
            finally:
                worker.join(5)
                client.close()

        # Each thread uses its own socket pair via the thread-local client above.
        threads = []
        for value in (0.1, -0.2, 0.3):
            def target(v=value):
                one(v)
            threads.append(threading.Thread(target=target))
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join(10)
        self.assertEqual(errors, [])
        self.assertEqual(results[0.1], {int(0.1 * 32767)})
        self.assertEqual(results[-0.2], {int(-0.2 * 32767)})
        self.assertEqual(results[0.3], {int(0.3 * 32767)})


def read_kinds_after_header(client, provider):
    frames = read_kinds(client, provider)
    return [(kind, body) for kind, body in frames if kind == b"P"]


if __name__ == "__main__":
    unittest.main()
