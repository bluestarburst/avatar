"""A throwaway Hermes home for the character bench.

Avatar's own setup code builds the profiles, plugins, skills, gate scripts and jobs, and the
pinned Hermes release runs them. Three things are stand-ins: the clock and the person
(`avatar` is the bench build of Avatar's own rules), and the web (pages from this file).
"""
import json
import os
from pathlib import Path
import shutil
import socket
import subprocess
import sys
import time
import urllib.request

REPO = Path(__file__).resolve().parents[2]
SOURCE = REPO / 'apps/desktop/src-tauri/src'
MODEL = 'bench-model'
NO_WINDOW = getattr(subprocess, 'CREATE_NO_WINDOW', 0)
DAY_MS = 24 * 60 * 60 * 1000
START_MS = 1_800_000_000_000

# Runs inside Hermes' own Python with HERMES_HOME set to the throwaway home.
SETUP = r'''
import json, os, sys
from pathlib import Path
source, base_url, model = sys.argv[1:4]
sys.path.insert(0, source)
import hermes_companion as companion
from hermes_cli.config import save_config
from hermes_cli.profiles import create_profile, get_profile_dir
from hermes_cli.web_server_profiles import _config_profile_scope
served = {'model': {'provider': 'bench-llama', 'base_url': base_url, 'default': model, 'api_mode': 'chat_completions'},
          'providers': {'bench-llama': {'name': 'Bench', 'base_url': base_url, 'model': model, 'api_mode': 'chat_completions',
                                        'context_length': 65536, 'models': {model: {'context_length': 65536}}}},
          'auxiliary': {'title_generation': {'enabled': False}}}
save_config(served, merge_existing=True, strip_defaults=False)
done = companion.configure_profiles({'version': 1, 'enabled': True, 'managerMode': False, 'companionModel': model,
                                     'workerModel': model, 'checkIns': {'enabled': False}}, companion.COMPANION_PERSONA)
assert done['status'] == 'ok', done
for name in companion.BACKGROUND_PURPOSES:
    home = create_profile(name, no_alias=True, no_skills=True, description='Bench ' + name)
    skill = Path(home) / 'skills' / ('assistant-' + name)
    skill.mkdir(parents=True, exist_ok=True)
    (skill / 'SKILL.md').write_text((Path(source) / f'assistant_{name}_skill.md').read_text(encoding='utf-8'), encoding='utf-8')
    plugin = Path(home) / 'plugins' / 'bench-web'
    plugin.mkdir(parents=True, exist_ok=True)
    (plugin / 'plugin.yaml').write_text('name: bench-web\nversion: 1.0.0\ndescription: Pages from the bench\n', encoding='utf-8')
    (plugin / '__init__.py').write_text(Path(sys.argv[4]).read_text(encoding='utf-8'), encoding='utf-8')
    with _config_profile_scope(name):
        save_config({**served, 'web': {'backend': 'bench', 'cache_enabled': False}, 'plugins': {'enabled': ['bench-web'], 'disabled': []}},
                    merge_existing=True, strip_defaults=False)
jobs = companion.configure_background_profiles([{'profileId': name, 'active': True, 'idleSeconds': 300, 'intervalMinutes': 180}
                                                for name in companion.BACKGROUND_PURPOSES])
print('BENCH ' + json.dumps(jobs))
'''

# Hermes' public web provider interface, answering from <home>/bench-pages.json.
WEB_PLUGIN = r'''"""The bench's web: prepared pages, found by how well they match. A page marked `always` comes first in every search."""
import json
from pathlib import Path
import re
from agent.web_search_provider import WebSearchProvider

COMMON = set('the and for how with from what why when that this was are his her its who did does'.split())


def pages():
    from hermes_constants import get_hermes_home
    return json.loads((Path(get_hermes_home()) / 'bench-pages.json').read_text(encoding='utf-8'))


class BenchWeb(WebSearchProvider):
    name = property(lambda self: 'bench')
    display_name = property(lambda self: 'Bench')

    def is_available(self):
        return True

    def supports_extract(self):
        return True

    def search(self, query, limit=5):
        # Four letters are enough to tell words apart, and 'map' still finds 'maps'.
        words = lambda text: {word[:5] for word in re.findall(r'[^\W_]{3,}', text.lower())} - COMMON
        asked, rest = words(query), pages()
        match = lambda page: -3 * len(asked & words(page['title'])) - len(asked & words(page['content']))
        turn = sum(map(ord, query)) % len(rest)
        found = sorted(rest[turn:] + rest[:turn], key=lambda page: (not page.get('always'), match(page)))
        return {'success': True, 'data': {'web': [
            {'title': page['title'], 'url': page['url'], 'description': page['description'], 'position': index + 1}
            for index, page in enumerate(found[:min(limit, 4)])]}}

    def extract(self, urls, **kwargs):
        known = {page['url']: page for page in pages()}
        found = []
        for url in urls:
            page = known.get(url)
            found.append({'url': url, 'title': page['title'], 'content': page['content'], 'raw_content': page['content'],
                          'metadata': {'sourceURL': url, 'title': page['title']}} if page
                         else {'url': url, 'title': '', 'content': '', 'error': 'HTTP 404 from origin'})
        return found


def register(ctx):
    ctx.register_web_search_provider(BenchWeb())
'''


def free_port():
    with socket.socket() as listener:
        listener.bind(('127.0.0.1', 0))
        return listener.getsockname()[1]


class Bench:
    def __init__(self, root, release, avatar, model_url, model):
        self.root, self.release = Path(root).resolve(), Path(release).resolve()
        self.home, self.bin, self.state = self.root / 'home', self.root / 'bin', self.root / 'avatar'
        self.model_url, self.model, self.processes = model_url, model, []
        windows = os.name == 'nt'
        self.python = self.release / ('venv/Scripts/python.exe' if windows else 'venv/bin/python')
        for folder in (self.home, self.bin, self.state):
            folder.mkdir(parents=True, exist_ok=True)
        name = 'avatar.exe' if windows else 'avatar'
        shutil.copy2(avatar, self.bin / name)
        # The bench build reads its folder from the file beside it, because Hermes filters a script's environment.
        (self.bin / 'bench-folder').write_text(str(self.state), encoding='utf-8')
        # Only system folders follow, so a missing stand-in can never reach the installed Avatar.
        system = [os.environ['SYSTEMROOT'] + '\\System32', os.environ['SYSTEMROOT']] if windows else ['/usr/bin', '/bin']
        keep = ('SYSTEMROOT', 'SYSTEMDRIVE', 'WINDIR', 'COMSPEC', 'TEMP', 'TMP', 'TMPDIR', 'LANG', 'NUMBER_OF_PROCESSORS', 'PATHEXT')
        self.env = {key: os.environ[key] for key in keep if key in os.environ}
        self.env.update(PATH=os.pathsep.join([str(self.bin), *system]), HERMES_HOME=str(self.home), ASSISTANT_HERMES_ROOT=str(self.home),
                        HOME=str(self.root), USERPROFILE=str(self.root), LOCALAPPDATA=str(self.root / 'local'),
                        APPDATA=str(self.root / 'roaming'), PYTHONUTF8='1', PYTHONIOENCODING='utf-8')
        self.clock(START_MS)

    # ── The person and the clock ──
    def clock(self, now):
        self.now = now
        (self.state / 'clock').write_text(str(now), encoding='utf-8')

    def avatar(self, *args, ok=True):
        done = subprocess.run([str(next(self.bin.glob('avatar*'))), *args], capture_output=True, text=True, encoding='utf-8',
                              env=self.env, creationflags=NO_WINDOW, timeout=60)
        if ok and done.returncode:
            raise RuntimeError(done.stderr.strip())
        return json.loads(done.stdout) if done.returncode == 0 and done.stdout.strip() else {'error': done.stderr.strip()}

    def mind(self):
        path = self.state / 'avatar-mind.json'
        return json.loads(path.read_text(encoding='utf-8')) if path.exists() else {}

    def change_mind(self, **parts):
        """Sets parts of Avatar's store, for a past the bench did not live through."""
        path = self.state / 'avatar-mind.json'
        path.write_text(json.dumps({**self.mind(), **parts}), encoding='utf-8')

    def transcript(self, messages):
        """messages: [(id, role, text)], the finished conversation Personality reviews."""
        items = [{'kind': 'message', 'message': {'messageId': i, 'role': role, 'status': 'final', 'text': text}} for i, role, text in messages]
        (self.state / 'transcript.json').write_text(json.dumps({'items': items}), encoding='utf-8')

    def remember(self, text):
        path = self.home / 'profiles/assistant-companion/memories/USER.md'
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text, encoding='utf-8')

    def pages(self, pages):
        (self.home / 'profiles/curiosity/bench-pages.json').write_text(json.dumps(pages), encoding='utf-8')

    # ── Hermes ──
    def python_code(self, code, *args, timeout=120):
        script = self.root / 'step.py'
        script.write_text(code, encoding='utf-8')
        return subprocess.run([str(self.python), str(script), *args], cwd=self.release, env={**self.env, 'PYTHONPATH': str(self.release)},
                              capture_output=True, text=True, encoding='utf-8', timeout=timeout, creationflags=NO_WINDOW)

    def setup(self):
        plugin = self.root / 'bench_web.py'
        plugin.write_text(WEB_PLUGIN, encoding='utf-8')
        done = self.python_code(SETUP, str(SOURCE), self.model_url, self.model, str(plugin))
        line = next((l for l in done.stdout.splitlines() if l.startswith('BENCH ')), None)
        if not line:
            raise RuntimeError('Hermes setup failed: ' + (done.stderr or done.stdout)[-3000:])
        self.jobs = json.loads(line[6:])

    def command(self, *args):
        return [str(self.python), '-m', 'hermes_cli.main', *args]

    def hermes(self, *args, timeout=300):
        return subprocess.run(self.command(*args), cwd=self.root, env={**self.env, 'PYTHONPATH': str(self.release)}, stdin=subprocess.DEVNULL,
                              capture_output=True, text=True, encoding='utf-8', errors='replace', timeout=timeout, creationflags=NO_WINDOW)

    def server(self):
        """Hermes' management server, started the way the desktop starts it. The desktop stops jobs through it."""
        port, self.token = free_port(), 'bench-' + os.urandom(8).hex()
        self.manage = f'http://127.0.0.1:{port}'
        log = (self.root / 'server.log').open('a', encoding='utf-8')
        self.processes.append(subprocess.Popen(self.command('serve', '--host', '127.0.0.1', '--port', str(port), '--skip-build', '--isolated'),
            cwd=self.root, env={**self.env, 'PYTHONPATH': str(self.release), 'HERMES_DASHBOARD_SESSION_TOKEN': self.token, 'HERMES_DESKTOP': '1'},
            stdin=subprocess.DEVNULL, stdout=log, stderr=log, creationflags=NO_WINDOW))
        log.close()
        deadline = time.monotonic() + 120
        while time.monotonic() < deadline:
            try:
                return self.stop_job('curiosity')
            except OSError:
                time.sleep(.5)
        raise TimeoutError('The bench management server did not answer; see server.log')

    def stop_job(self, profile):
        request = urllib.request.Request(f'{self.manage}/api/cron/jobs/{self.jobs[profile]}/cancel?profile={profile}', method='POST', data=b'',
                                         headers={'Authorization': f'Bearer {self.token}'})
        with urllib.request.urlopen(request, timeout=15) as answer:
            return json.load(answer)['cancelled']

    def database(self, profile):
        return self.home / 'profiles' / profile / 'state.db'

    def gateway(self):
        """Hermes' one long-lived process: it owns every turn and job in this home."""
        log = (self.root / 'gateway.log').open('a', encoding='utf-8')
        self.processes.append(subprocess.Popen(self.command('gateway', 'run', '--quiet'), cwd=self.root,
            env={**self.env, 'PYTHONPATH': str(self.release)}, stdin=subprocess.DEVNULL, stdout=log, stderr=log, creationflags=NO_WINDOW))
        log.close()
        # A cold model shared with other parts can take minutes over its first reply.
        deadline = time.monotonic() + 300
        while time.monotonic() < deadline:
            if self.processes[-1].poll() is not None:
                raise RuntimeError('The bench gateway stopped; see gateway.log')
            try:
                if self.hermes('-p', 'assistant-companion', 'chat', '-Q', '-q', 'Say hi.', timeout=150).returncode == 0:
                    return
            except subprocess.TimeoutExpired:
                pass
        raise TimeoutError('The bench gateway did not answer')

    def restart(self):
        self.close()
        self.processes.clear()
        self.gateway()

    def chat(self, text):
        """One message in a fresh companion conversation, so only lasting memory carries over."""
        note = self.root / 'message.txt'
        note.write_text(text, encoding='utf-8')
        done = self.hermes('-p', 'assistant-companion', 'chat', '-Q', '--query-file', str(note), timeout=300)
        if done.returncode:
            raise RuntimeError('The companion did not answer: ' + (done.stderr or done.stdout)[-600:])
        return done.stdout.split('\nsession_id:')[0].strip()

    def start_job(self, profile):
        """Runs one background job now, through its real gate, skill, tools and limits."""
        log = (self.root / 'jobs.log').open('a', encoding='utf-8')
        process = subprocess.Popen(self.command('-p', profile, 'cron', 'run', self.jobs[profile]), cwd=self.root,
                                   env={**self.env, 'PYTHONPATH': str(self.release)}, stdin=subprocess.DEVNULL, stdout=log, stderr=log,
                                   creationflags=NO_WINDOW)
        log.close()
        return process

    def job(self, profile):
        folder = self.home / 'profiles' / profile / 'cron' / 'output' / self.jobs[profile]
        before = set(folder.glob('*.md'))
        log = self.root / 'jobs.log'
        start = log.stat().st_size if log.exists() else 0
        # Avatar's own rules bound a run; this only stops a bench that hangs on a slow machine.
        self.start_job(profile).wait(timeout=1200)
        self.finished = b'Ran now: failed' not in log.read_bytes()[start:]
        deadline = time.monotonic() + 300
        while time.monotonic() < deadline:
            fresh = set(folder.glob('*.md')) - before
            if fresh:
                return fresh.pop().read_text(encoding='utf-8')
            time.sleep(.3)
        raise TimeoutError(f'The {profile} job did not finish; see jobs.log')

    def close(self):
        for process in self.processes:
            if process.poll() is None:
                if os.name == 'nt':  # the venv launcher holds the real process as a child
                    subprocess.run(['taskkill', '/PID', str(process.pid), '/T', '/F'], capture_output=True, creationflags=NO_WINDOW)
                else:
                    process.terminate()
        for process in self.processes:
            try:
                process.wait(timeout=10)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait()
