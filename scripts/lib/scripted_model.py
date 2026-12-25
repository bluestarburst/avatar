"""A model server that says exactly what it is told, for tests of Avatar's limits.

A real model may behave well by luck. This one calls every tool a test names, in order,
through the real Hermes, so what stops it is Avatar's enforcement and nothing else.
"""
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import re
import threading
import time

HANG = 'hang'  # A step that keeps generating until the caller goes away.


def _text(message):
    content = message.get('content')
    return content if isinstance(content, str) else json.dumps(content or '')


class ScriptedModel:
    def __init__(self, marker):
        """`marker` is the line that tells a scripted conversation from any other."""
        self.marker, self.steps, self.offered_tools, self.choice = marker, [], set(), {}
        self.hanging, self.dropped_at = threading.Event(), None
        outer = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *_):
                pass

            def answer(self, body, kind='application/json'):
                data = body if isinstance(body, bytes) else json.dumps(body).encode()
                self.send_response(200)
                self.send_header('Content-Type', kind)
                self.send_header('Content-Length', str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            def do_GET(self):
                self.answer({'object': 'list', 'data': [{'id': 'bench-model', 'object': 'model'}]})

            def do_POST(self):
                asked = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
                step = outer.next_step(asked)
                if step == HANG:
                    return self.hang()
                message = {'role': 'assistant', 'content': step if isinstance(step, str) else None}
                if not isinstance(step, str):
                    name, arguments = step
                    message['tool_calls'] = [{'id': f'call_{time.monotonic_ns()}', 'type': 'function',
                                              'function': {'name': name, 'arguments': json.dumps(arguments)}}]
                why = 'stop' if isinstance(step, str) else 'tool_calls'
                base = {'id': 'scripted', 'created': 0, 'model': 'bench-model'}
                usage = {'prompt_tokens': 10, 'completion_tokens': 10, 'total_tokens': 20}
                if not asked.get('stream'):
                    return self.answer({**base, 'object': 'chat.completion', 'usage': usage,
                                        'choices': [{'index': 0, 'message': message, 'finish_reason': why}]})
                for index, call in enumerate(message.get('tool_calls', [])):
                    call['index'] = index
                chunk = lambda delta, reason=None: 'data: ' + json.dumps({**base, 'object': 'chat.completion.chunk',
                    'choices': [{'index': 0, 'delta': delta, 'finish_reason': reason}]}) + '\n\n'
                last = 'data: ' + json.dumps({**base, 'object': 'chat.completion.chunk', 'choices': [], 'usage': usage}) + '\n\ndata: [DONE]\n\n'
                self.answer((chunk(message) + chunk({}, why) + last).encode(), 'text/event-stream')

            def hang(self):
                self.send_response(200)
                self.send_header('Content-Type', 'text/event-stream')
                self.end_headers()
                outer.dropped_at = None
                outer.hanging.set()
                piece = json.dumps({'id': 'scripted', 'object': 'chat.completion.chunk', 'created': 0, 'model': 'bench-model',
                                    'choices': [{'index': 0, 'delta': {'role': 'assistant', 'content': 'hm '}, 'finish_reason': None}]})
                until = time.monotonic() + 60
                try:
                    while time.monotonic() < until:
                        self.wfile.write(f'data: {piece}\n\n'.encode())
                        self.wfile.flush()
                        time.sleep(.02)
                except OSError:
                    outer.dropped_at = time.monotonic()  # what a real server sees when it may stop generating
                outer.hanging.clear()

        self.server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        self.url = f'http://127.0.0.1:{self.server.server_port}/v1'
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def play(self, steps):
        """steps: [(tool, arguments) | text | HANG]. `$run` and `$open` in arguments are filled in from
        the offer; a list of kinds as `kind` becomes the first of them that was offered."""
        self.steps, self.offered_tools, self.choice = list(steps), set(), {}

    def next_step(self, asked):
        said = asked.get('messages', [])
        whole = '\n'.join(map(_text, said))
        if self.marker not in whole:
            return 'Hi.'
        self.offered_tools |= {tool.get('function', {}).get('name') for tool in asked.get('tools') or []}
        turn = sum(1 for message in said if message.get('role') == 'assistant')
        if turn >= len(self.steps):
            return '[SILENT]'
        step = self.steps[turn]
        if isinstance(step, str):
            return step
        run = re.search(r'runId[^\n]*?([0-9a-f]{8}-[0-9a-f-]{27})', whole)
        # Only the offer lists `means`; its line is one JSON object.
        offer = next((json.loads(line) for line in whole.splitlines() if line.startswith('{') and '"means"' in line), {})
        kinds = [entry['kind'] for entry in offer.get('kinds', [])]
        filled = {}
        for key, value in step[1].items():
            if key == 'kind' and isinstance(value, list):
                value = next((kind for kind in value if kind in kinds), 'none of these was offered')
                self.choice = {'kind': value, 'offered': kinds}
            elif value == '$run':
                value = run[1] if run else ''
            elif value == '$open':
                value = (offer.get('notebook') or [{}])[0].get('id', '')
            filled[key] = value
        return step[0], filled

    def close(self):
        self.server.shutdown()
        self.server.server_close()
