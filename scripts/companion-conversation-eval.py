"""Local, read-only history/model comparison. Evaluates conversational output;
not a substitute for the real Hermes execution/approval contract check.
"""
import argparse
import importlib.util
import json
from pathlib import Path
import sqlite3
import time
import urllib.request


def generate(model, messages):
    start = time.perf_counter(); first = None; chunks = []; final = {}
    request = urllib.request.Request('http://127.0.0.1:11434/api/chat', data=json.dumps({
        'model': model, 'messages': messages, 'stream': True, 'think': False, 'keep_alive': '10m',
        'options': {'num_ctx': 64000, 'num_predict': 160, 'temperature': 0},
    }).encode(), headers={'Content-Type': 'application/json'})
    with urllib.request.urlopen(request, timeout=180) as response:
        for line in response:
            event = json.loads(line); text = event.get('message', {}).get('content', '')
            if text:
                first = first or time.perf_counter() - start; chunks.append(text)
            if event.get('done'): final = event
    return {'reply': ''.join(chunks), 'firstTokenSeconds': first, 'elapsedSeconds': time.perf_counter() - start,
        'promptTokens': final.get('prompt_eval_count'), 'replyTokens': final.get('eval_count')}


def main(history_db, session_id, output):
    repo = Path(__file__).resolve().parents[1]
    spec = importlib.util.spec_from_file_location('life', repo / 'apps/desktop/src-tauri/src/hermes_acp_lifecycle.py')
    life = importlib.util.module_from_spec(spec); spec.loader.exec_module(life)
    connection = sqlite3.connect(f'file:{history_db}?mode=ro', uri=True)
    # Read the actual existing session, without copying credentials or changing it.
    rows = connection.execute('SELECT role, content FROM messages WHERE session_id=? AND role IN (\'user\',\'assistant\') ORDER BY id DESC LIMIT 20', (session_id,)).fetchall(); connection.close()
    history = [{'role': role, 'content': content[:4000]} for role, content in reversed(rows) if isinstance(content, str) and content.strip()]
    prompts = ["Hey! What should I call you, and what snack do you like?", "I prefer chocolate to bread.",
        "Can you handle it for me?", "Let's change the subject. I'm tired after work.",
        "The worker failed to create my file. Is it done?", "What do you remember about me?"]
    results = []
    for model in ['qwen3.5:0.8b', 'qwen3.5:4b']:
        generate(model, [{'role': 'user', 'content': 'Reply OK.'}])  # exclude weight load from warm measurements
        for lane, prior in [('existing', history), ('fresh', [])]:
            messages = [{'role': 'system', 'content': life.CONVERSATION_PERSONA + '\nConfirmed preferences: The person is Morgan. Morgan likes quiet walks.\nDo not execute tools in this conversational evaluation.'}, *prior]
            for prompt in prompts:
                messages.append({'role': 'user', 'content': prompt})
                result = {'model': model, 'history': lane, 'prompt': prompt, **generate(model, messages)}
                messages.append({'role': 'assistant', 'content': result['reply']}); results.append(result)
                print(json.dumps(result), flush=True)
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(json.dumps({'existingHistoryMessageCount': len(history), 'generation': {'temperature': 0, 'maxTokens': 160, 'context': 64000}, 'results': results}, indent=2))


if __name__ == '__main__':
    p = argparse.ArgumentParser(); p.add_argument('--history-db', type=Path, required=True); p.add_argument('--session-id', required=True); p.add_argument('--output', type=Path, required=True)
    args = p.parse_args(); main(args.history_db, args.session_id, args.output)
