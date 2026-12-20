"""Installed Hermes file-tool receipt contract; disposable home, no inference.

Protects report delivery after ordinary native edits. The actual file tools and
native read tracker own writes, stale detection, and hashing; no mock receipts.
"""
import hashlib
import json
import os
from pathlib import Path
import sys
import tempfile

hermes = Path(sys.argv[1]).resolve()
sources = Path(__file__).parents[1] / 'src-tauri/src'
sys.path[:0] = [str(sources), str(hermes)]
with tempfile.TemporaryDirectory(prefix='hermes-report-contract-') as temporary:
    home = Path(temporary).resolve()
    os.environ['HERMES_HOME'] = str(home)
    os.environ['ASSISTANT_HERMES_NATIVE_CONVERSATION_VERSION'] = '1'
    os.environ['ASSISTANT_HERMES_NATIVE_HANDOFF_VERSION'] = '0'
    from hermes_native_conversation import install_plugin
    install_plugin(home, (sources/'hermes_native_conversation.py').read_text(),
        (sources/'report_receipts.py').read_text())
    from hermes_cli.plugins import discover_plugins
    discover_plugins()
    from model_tools import handle_function_call
    from hermes_state import SessionDB
    from hermes_native_conversation import goal_native_reports
    path = home/'.assistant-reports/findings.md'
    def call(name, args, task='report-contract'):
        return json.loads(handle_function_call(name,args,task_id=task,
            tool_call_id='contract-'+name,session_id=task))
    original = '# Findings\nOriginal evidence.\n'
    written = call('write_file', {'path':str(path),'content':original})
    assert written.get('verified') is True, written
    patched = call('patch', {'path':str(path),'old_string':'Original evidence.',
                            'new_string':'Refined evidence.'})
    assert patched.get('success') is True, patched
    expected = b'# Findings\nRefined evidence.\n'
    receipt = patched.get('assistantMarkdownReport')
    assert receipt == {'path':str(path),'sha256':hashlib.sha256(expected).hexdigest(),
                       'byteLength':len(expected)}, ('Native edit has no current report receipt',patched)
    assert path.read_bytes() == expected
    # Persist actual native outputs and exercise the completed-goal projection:
    # the edited receipt replaces the old write rather than adding a second link.
    db = SessionDB(home/'state.db')
    db.create_session('report-session','tui')
    user = db.append_message('report-session','user','Research and save a report.')
    for name,args,result in (
        ('write_file', {'path':str(path),'content':original}, written),
        ('patch', {'path':str(path),'old_string':'Original evidence.','new_string':'Refined evidence.'}, patched)):
        identity = 'saved-'+name
        db.append_message('report-session','assistant',tool_calls=[{'id':identity,'type':'function',
            'function':{'name':name,'arguments':json.dumps(args)}}])
        db.append_message('report-session','tool',json.dumps(result),tool_name=name,tool_call_id=identity)
    final = db.append_message('report-session','assistant','Research complete.')
    reports = goal_native_reports(home,db,'report-session',user,final)
    assert len(reports)==1 and {k:reports[0][k] for k in receipt}==receipt, reports
    db.close()
    # A foreign task has no whole-file baseline; an external edit invalidates
    # the original task's baseline too. Neither may mint an authorized receipt.
    foreign = call('patch', {'path':str(path),'old_string':'Refined evidence.',
                            'new_string':'Foreign evidence.'},task='foreign-task')
    assert foreign.get('success') is True, foreign
    assert 'assistantMarkdownReport' not in foreign
    failed = call('patch', {'path':str(path),'old_string':'Missing evidence.',
                           'new_string':'Invented evidence.'})
    assert failed.get('error') and 'assistantMarkdownReport' not in failed, failed
    print('Installed native report write/edit receipt contract passed; no inference.')
