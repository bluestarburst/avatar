"""Actual Fabric registration and caller carriage into the native endpoint.

The production native helper supplies its provider config and credential refs.
This probe uses an independent signing fixture, not an actual Hermes run. It
qualifies transport/registration only and performs no inference or OS input.
"""
import asyncio
import base64
import json
import os
import socket
import subprocess
import sys
import time
import uuid

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client


def encode(data):
    return base64.urlsafe_b64encode(data).decode().rstrip('=')


def port():
    with socket.socket() as sock:
        sock.bind(('127.0.0.1', 0))
        return sock.getsockname()[1]


def content(result):
    assert not result.is_error, result
    return json.loads(next(item.text for item in result.content if item.type == 'text'))


async def scenario(config):
    key = Ed25519PrivateKey.generate()
    public = encode(key.public_key().public_bytes_raw())
    env = dict(os.environ, FABRIC_MANAGED_SECRET_DIR=config['secrets'],
        FABRIC_DATABASE=config['database'], FABRIC_MCP_CALLER_PUBLIC_KEY=public)
    http, proxy = port(), port()
    while http == proxy:
        proxy = port()
    daemon = subprocess.Popen([config['fabric'], 'daemon', '--bind', f'127.0.0.1:{http}',
        '--proxy-bind', f'127.0.0.1:{proxy}', '--upstream-config', config['provider']],
        env=env, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
    try:
        deadline = time.monotonic() + 15
        while True:
            assert daemon.poll() is None, 'Disposable Fabric daemon failed to register the native provider'
            try:
                with socket.create_connection(('127.0.0.1', proxy), timeout=.1):
                    break
            except OSError:
                assert time.monotonic() < deadline, 'Fabric readiness timed out'
                await asyncio.sleep(.05)
        params = StdioServerParameters(command=config['fabric'],
            args=['mcp', '--daemon-address', f'127.0.0.1:{proxy}'], env=env)
        async with stdio_client(params) as (reader, writer):
            async with ClientSession(reader, writer) as session:
                await session.initialize()
                descriptor = content(await session.call_tool('fabric_get_tool', {'toolId': 'avatar.inspect_placement'}))
                args = {'toolId': descriptor['stableId'], 'descriptorDigest': descriptor['descriptorDigest'],
                    'input': {}, 'idempotencyKey': 'native-provider-once'}

                def proof(profile='default', arguments=None):
                    now = int(time.time() * 1000)
                    identity = 'assistant.native-hermes.v1:' + encode(json.dumps({
                        'deviceId': 'desktop-1', 'profileId': profile,
                        'sessionId': 'actual-session', 'runId': 'real-run'}, separators=(',', ':')).encode())
                    payload = json.dumps({'version': 1, 'audience': 'fabric.mcp.caller.v1',
                        'callerIdentity': identity, 'toolName': 'fabric_call_tool',
                        'arguments': arguments or args, 'issuedAtMs': now,
                        'expiresAtMs': now+30000, 'nonce': str(uuid.uuid4())}, separators=(',', ':')).encode()
                    return {'app.openrtc.fabric/caller.v1': {'payload': encode(payload), 'signature': encode(key.sign(payload))}}

                result = content(await session.call_tool('fabric_call_tool', args, meta=proof()))
                assert result['structuredContent'] == {'status': 'accepted', 'ownerEpoch': 'native-fabric-epoch'}, result
                # A fresh proof for the same idempotency key must use Fabric's
                # retained result instead of executing another provider call.
                repeated = content(await session.call_tool('fabric_call_tool', args, meta=proof()))
                assert repeated['structuredContent'] == result['structuredContent']
                companion_args = {**args, 'idempotencyKey': 'companion-denied'}
                companion = content(await session.call_tool('fabric_call_tool', companion_args,
                    meta=proof('assistant-companion', companion_args)))
                assert companion.get('isError') is True or companion.get('error') is not None, companion
        print(json.dumps({'status': 'passed', 'productionQualified': False,
            'transport': 'Fabric secret refs -> SDK provider -> native endpoint',
            'providerRegistered': True, 'callerDelivered': True,
            'idempotentResultRetained': True, 'companionRejected': True}))
    finally:
        if daemon.poll() is None:
            daemon.terminate()
            try:
                daemon.wait(timeout=3)
            except subprocess.TimeoutExpired:
                daemon.kill(); daemon.wait(timeout=3)
        daemon.stderr.close()


if __name__ == '__main__':
    asyncio.run(scenario(json.load(sys.stdin)))
