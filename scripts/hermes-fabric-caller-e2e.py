"""Opt-in adapter transport qualification with installed Hermes and a real Fabric daemon.

Uses the stock Hermes MCP registry/loop, real ACP SDK connections and an independent
fixture signing authority. No inference, OS input, live homes, or production grants.
This does not prove native Avatar admission or qualify a guided computer-use task.
"""
import argparse
import asyncio
import base64
import hashlib
import json
import os
from pathlib import Path
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import types
import uuid

REPO = Path(__file__).resolve().parents[1]
META = 'app.openrtc.fabric/caller.v1'


def encode(value):
    return base64.urlsafe_b64encode(value).decode().rstrip('=')


def free_port():
    with socket.socket() as s:
        s.bind(('127.0.0.1', 0))
        return s.getsockname()[1]


async def scenario(args):
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
    from acp.agent import AgentSideConnection
    from acp import connect_to_agent
    children = []
    with tempfile.TemporaryDirectory(prefix='assistant-fabric-adapter-') as temp:
        root = Path(temp)
        user = root / 'user'; user.mkdir()
        home = root / 'hermes'; home.mkdir()
        # Set the disposable home before importing any Hermes code or caches.
        kept = {k: v for k, v in os.environ.items() if k in ('PATH', 'LANG', 'TMPDIR', 'SYSTEMROOT')}
        os.environ.clear(); os.environ.update(kept, HOME=str(user), HERMES_HOME=str(home))
        sys.path.insert(0, str(args.hermes_source))
        source = REPO / 'apps/desktop/src-tauri/src'
        sys.path.insert(0, str(source))
        import hermes_acp_lifecycle as adapter
        key = Ed25519PrivateKey.generate()
        public = encode(key.public_key().public_bytes_raw())
        os.environ['ASSISTANT_FABRIC_CALLER_PUBLIC_KEY'] = public
        assert adapter.install_fabric_caller(), 'Installed Hermes/MCP implementation is unsupported'
        from tools import mcp_tool_handlers as handlers, mcp_tool_loop as loop
        from tools.mcp_tool_lifecycle import shutdown_mcp_servers
        if args.negative_control:
            # Remove the new adapter in this disposable process only. The real
            # provider must observe anonymous mcp and fail the identity assertion.
            handlers._call_tool_racing_stdio_death = handlers._call_tool_racing_stdio_death.__wrapped__

        receipt = root / 'provider.jsonl'
        config = root / 'provider.json'
        config.write_text(json.dumps({'providerId': 'fixture', 'executable': shutil.which('node'),
            'args': [str(args.fabric_source / 'scripts/e2e-stdio-mcp-provider.mjs'), '--caller-receipt', str(receipt)], 'callTimeoutSecs': 5}))
        config.chmod(0o600)
        http_port, proxy_port = free_port(), free_port()
        while http_port == proxy_port: proxy_port = free_port()
        env = dict(os.environ, FABRIC_MANAGED_SECRET_DIR=str(root / 'credentials'),
            FABRIC_DATABASE=str(root / 'catalog.sqlite'), FABRIC_MCP_CALLER_PUBLIC_KEY=public)
        diagnostic = (root / 'daemon.log').open('wb')
        daemon = subprocess.Popen([str(args.fabric), 'daemon', '--bind', f'127.0.0.1:{http_port}',
            '--proxy-bind', f'127.0.0.1:{proxy_port}', '--upstream-config', str(config)], env=env,
            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=diagnostic)
        children.append(daemon)
        bridge, states = None, []
        connections, writers = [], []
        accepted = asyncio.Queue()
        signer_calls = []
        block = asyncio.Event()
        blocked = asyncio.Event()
        hold = False
        replied = asyncio.Event()

        class Authority:
            async def ext_method(self, method, params):
                assert method == 'assistant/fabric/attest', method
                assert set(params) == {'sessionId', 'requestId', 'toolName', 'arguments', 'publicKey'}
                assert params['publicKey'] == public
                signer_calls.append(params)
                if hold:
                    blocked.set()
                    await block.wait()
                    replied.set()
                now = int(time.time() * 1000)
                payload = json.dumps({'version': 1, 'audience': 'fabric.mcp.caller.v1',
                    'callerIdentity': 'adapter-fixture:' + params['sessionId'] + ':' + params['requestId'],
                    'toolName': params['toolName'], 'arguments': params['arguments'],
                    'issuedAtMs': now, 'expiresAtMs': now + 30000, 'nonce': str(uuid.uuid4())}, separators=(',', ':')).encode()
                return {'payload': encode(payload), 'signature': encode(key.sign(payload))}

        async def accept(reader, writer):
            writers.append(writer)
            conn = AgentSideConnection(types.SimpleNamespace(), writer, reader)
            connections.append(conn)
            await accepted.put(conn)

        listener = await asyncio.start_server(accept, '127.0.0.1', 0)
        try:
            deadline = time.monotonic() + 15
            while True:
                assert daemon.poll() is None, 'Disposable Fabric daemon exited'
                try:
                    with socket.create_connection(('127.0.0.1', proxy_port), timeout=.1): break
                except OSError:
                    if time.monotonic() > deadline: raise TimeoutError('Fabric readiness timed out')
                    await asyncio.sleep(.05)
            address = listener.sockets[0].getsockname()
            reader, writer = await asyncio.open_connection(*address)
            writers.append(writer)
            client = connect_to_agent(Authority(), writer, reader)
            connections.append(client)
            native = await accepted.get()
            # Direct Bot session creation is the production path that bypassed
            # ACP session/new. Exercise it with the real Hermes agent/DB/lease,
            # rather than registering MCP tools in the fixture itself.
            import yaml
            from acp_adapter.server import HermesACPAgent
            from hermes_companion import CompanionBridge, configure_profiles, COMPANION_PERSONA
            from acp import update_agent_message_text
            os.environ.update(ASSISTANT_HERMES_ROOT=str(home), ASSISTANT_HERMES_ROLE='worker')
            (home / 'config.yaml').write_text(yaml.safe_dump({'model': {'provider': 'ollama',
                'default': 'qwen3.5:0.8b', 'context_length': 64000},
                'platform_toolsets': {'acp': ['memory', 'no_mcp']}}))
            assert configure_profiles({'version': 1, 'enabled': True, 'companionModel': 'qwen3.5:0.8b',
                'workerModel': 'qwen3.5:0.8b', 'checkIns': {'enabled': False}}, COMPANION_PERSONA)['status'] == 'ok'
            os.environ['ASSISTANT_FABRIC_MCP_SERVERS'] = json.dumps([{'name': 'fabric', 'command': str(args.fabric),
                'args': ['mcp', '--daemon-address', f'127.0.0.1:{proxy_port}'], 'env': [
                    {'name': 'FABRIC_MANAGED_SECRET_DIR', 'value': env['FABRIC_MANAGED_SECRET_DIR']},
                    {'name': 'FABRIC_DAEMON_TOKEN_SERVICE', 'value': 'fixture-fabric'}]}])
            if args.negative_binding_control:
                async def no_attachment(*_): return {'version': 1, 'status': 'disabled'}
                adapter.attach_native_fabric = no_attachment
            server = HermesACPAgent()
            server._conn = native
            bridge = CompanionBridge(server, {'attached': {}}, asyncio.Lock(),
                lambda text, meta: update_agent_message_text(text).model_copy(update={'field_meta': meta}))
            canonical = await bridge.canonical_session(str(root))
            state = server.session_manager.get_session(canonical['sessionId']); states.append(state)
            from tools.mcp_tool_discovery import get_mcp_status
            assert canonical['status'] == 'ok' and canonical['fabricBinding']['status'] == 'ready', f'Direct Bot session did not attach the managed Fabric bridge: {canonical}; MCP={get_mcp_status({"fabric": {"command": str(args.fabric)}})}; tools={state.agent.valid_tool_names}'
            assert 'mcp__fabric__fabric_call_tool' in state.agent.valid_tool_names or 'tool_call' in state.agent.valid_tool_names
            # The companion role remains isolated even if native metadata is
            # accidentally supplied. Unsupported sources never expand tools.
            isolated = await asyncio.to_thread(server.session_manager.create_session, str(root)); states.append(isolated)
            os.environ['ASSISTANT_HERMES_ROLE'] = 'companion'
            assert (await adapter.attach_native_fabric(server, isolated))['status'] == 'isolated'
            assert not any(name.startswith('mcp__fabric__') for name in isolated.agent.valid_tool_names)
            os.environ['ASSISTANT_HERMES_ROLE'] = 'worker'
            original_pin = adapter.SOURCE_PINS['server']; adapter.SOURCE_PINS['server'] = '0' * 64
            try:
                assert (await adapter.attach_native_fabric(server, isolated))['status'] == 'unsupported'
                assert not any(name.startswith('mcp__fabric__') for name in isolated.agent.valid_tool_names)
            finally: adapter.SOURCE_PINS['server'] = original_pin
            get_tool = handlers._make_tool_handler('fabric', 'fabric_get_tool', 10)
            call_tool = handlers._make_tool_handler('fabric', 'fabric_call_tool', 10)
            # The native execution owner is independently tested in Rust. Here the
            # boundary under test is propagation of its scope across stock threads.
            scope = {'server': server, 'sid': state.session_id,
                'request_id': 'run-one', 'loop': asyncio.get_running_loop()}
            token = adapter._SCOPE.set(scope)
            try:
                descriptor = json.loads(await asyncio.to_thread(get_tool, {'toolId': 'e2e.echo'}))['result']
                if isinstance(descriptor, str): descriptor = json.loads(descriptor)
                args_call = {'toolId': descriptor['stableId'], 'descriptorDigest': descriptor['descriptorDigest'],
                    'input': {'message': 'real Hermes adapter'}, 'idempotencyKey': 'adapter-one'}
                from model_tools import handle_function_call
                target_tool = 'mcp__fabric__fabric_call_tool'
                exposed = target_tool in state.agent.valid_tool_names
                result = json.loads(await asyncio.to_thread(handle_function_call,
                    target_tool if exposed else 'tool_call', args_call if exposed else
                        {'calls': [{'name': target_tool, 'arguments': args_call}]},
                    session_id=state.session_id, enabled_toolsets=state.agent.enabled_toolsets,
                    disabled_toolsets=state.agent.disabled_toolsets))
                assert 'error' not in result, result
                rows = [json.loads(x) for x in receipt.read_text().splitlines()]
                assert len(rows) == 1 and rows[0]['metadata']['app.openrtc.fabric/callerIdentity'] == 'adapter-fixture:' + state.session_id + ':run-one', 'Provider did not receive the ACP-scoped caller identity'
                assert rows[0]['arguments'] == {'message': 'real Hermes adapter'} and META not in rows[0]['metadata']
                # The daemon key check must happen before requesting a proof.
                from tools.mcp_tool_discovery import _get_connected_server_for_call
                server = _get_connected_server_for_call('fabric')
                experiment = server.session.server_capabilities.experimental[META]
                original_key = experiment['publicKey']; experiment['publicKey'] = encode(Ed25519PrivateKey.generate().public_key().public_bytes_raw())
                before = len(signer_calls)
                denied = json.loads(await asyncio.to_thread(call_tool, {**args_call, 'idempotencyKey': 'changed-daemon'}))
                assert 'error' in denied and len(signer_calls) == before
                assert len(receipt.read_text().splitlines()) == 1
                experiment['publicKey'] = original_key
                # Cancel while the real ACP peer is considering the proof. Stock
                # MCP dispatch must not continue and leak an unowned side effect.
                hold = True
                future = asyncio.create_task(asyncio.to_thread(loop._run_on_mcp_loop,
                    lambda: handlers._call_tool_racing_stdio_death(server, 'fabric', 'fabric_call_tool',
                        {**args_call, 'idempotencyKey': 'cancelled-proof'}), .2))
                await asyncio.wait_for(blocked.wait(), 2)
                try: await future
                except TimeoutError: pass
                else: raise AssertionError('Stock MCP timeout did not cancel proof request')
                # The SDK does not guarantee remote generic-extension cancel.
                # Drain local cancellation, then send the deliberately late proof.
                await asyncio.to_thread(loop._run_on_mcp_loop, lambda: asyncio.sleep(0), 1)
                block.set(); await asyncio.wait_for(replied.wait(), 2)
                await asyncio.sleep(.1)
                assert len(receipt.read_text().splitlines()) == 1
            finally: adapter._SCOPE.reset(token)
            # Missing ACP scope fails closed, even though Fabric remains connected.
            before = len(signer_calls)
            denied = json.loads(await asyncio.to_thread(call_tool, {**args_call, 'idempotencyKey': 'no-scope'}))
            assert 'error' in denied and len(signer_calls) == before
            assert len(receipt.read_text().splitlines()) == 1
            evidence = {'status': 'passed', 'productionQualified': False, 'transport': 'Hermes MCP registry/loop -> real ACP SDK proof RPC -> Fabric daemon/proxy -> child MCP',
                'providerCalls': 1, 'scopePropagated': True, 'metadataDelivered': True,
                'nativeToolDispatcher': True,
                'directBotSessionBinding': True, 'companionNotAttached': True, 'unsupportedSessionAdapterRejected': True,
                'daemonMismatchRejected': True, 'cancelledProofNotDispatched': True, 'missingScopeRejected': True,
                'adapterSHA256': hashlib.sha256((REPO / 'apps/desktop/src-tauri/src/hermes_acp_lifecycle.py').read_bytes()).hexdigest(),
                'testSHA256': hashlib.sha256(Path(__file__).read_bytes()).hexdigest(),
                'ownerSourcesSHA256': {name: hashlib.sha256((source / name).read_bytes()).hexdigest()
                    for name in ('hermes_companion.py', 'hermes_team.py', 'hermes_backend.rs')},
                'fabricExecutableSHA256': hashlib.sha256(args.fabric.read_bytes()).hexdigest(),
                'qualifiedDependencyPins': adapter.FABRIC_CALLER_PINS}
            if args.output: args.output.write_text(json.dumps(evidence, indent=2) + '\n')
            print(json.dumps(evidence))
        finally:
            block.set()
            if bridge:
                for lease in bridge.leases.values(): lease.release()
            for state in states: state.agent.close()
            await asyncio.to_thread(shutdown_mcp_servers)
            for conn in connections: await conn.close()
            for writer in writers:
                writer.close(); await writer.wait_closed()
            listener.close(); await listener.wait_closed()
            for child in reversed(children):
                if child.poll() is None:
                    child.terminate()
                    try: child.wait(timeout=2)
                    except subprocess.TimeoutExpired: child.kill(); child.wait(timeout=2)
            diagnostic.close()


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--hermes-source', type=Path, required=True)
    parser.add_argument('--fabric-source', type=Path, required=True)
    parser.add_argument('--fabric', type=Path, required=True)
    parser.add_argument('--output', type=Path, help='Write a transport-only evidence receipt; never production qualification')
    parser.add_argument('--negative-control', action='store_true', help='Remove only the adapter in the disposable process; must fail the provider identity assertion')
    parser.add_argument('--negative-binding-control', action='store_true', help='Remove direct Bot session attachment in this disposable process; must fail the binding assertion')
    args = parser.parse_args()
    args.fabric = args.fabric.resolve(); args.fabric_source = args.fabric_source.resolve(); args.hermes_source = args.hermes_source.resolve()
    asyncio.run(scenario(args))
