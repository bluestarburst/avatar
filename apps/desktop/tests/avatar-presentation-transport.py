"""Actual SDK client -> child SDK server -> native socket. No inference/input.

Started by the Rust endpoint test; credentials arrive on private stdin.
The Rust test independently counts native dispatches, so this client cannot
manufacture successful native admission or substitute an echoed receipt.
"""
import asyncio
import base64
import json
import sys

from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client


def identity(profile, run='real-run'):
    data = json.dumps({'deviceId': 'desktop-1', 'profileId': profile,
        'sessionId': 'actual-session', 'runId': run}, separators=(',', ':')).encode()
    return 'assistant.native-hermes.v1:' + base64.urlsafe_b64encode(data).decode().rstrip('=')


async def scenario(config):
    params = StdioServerParameters(command=sys.executable,
        args=['-I', '-c', config['source'], config['socket']],
        env={'AVATAR_PRESENTATION_TOKEN': config['token']})
    async with stdio_client(params) as (reader, writer):
        async with ClientSession(reader, writer) as session:
            await session.initialize()
            names = {tool.name for tool in (await session.list_tools()).tools}
            assert 'avatar.inspect_placement' in names
            anonymous = await session.call_tool('avatar.inspect_placement', {})
            assert anonymous.is_error
            companion = await session.call_tool('avatar.inspect_placement', {},
                meta={'app.openrtc.fabric/callerIdentity': identity('assistant-companion')})
            assert companion.is_error
            result = await session.call_tool('avatar.inspect_placement', {},
                meta={'app.openrtc.fabric/callerIdentity': identity('default')})
            assert not result.is_error, result
            assert result.structured_content == {'status': 'accepted', 'ownerEpoch': 'native-owned-epoch'}
            malformed = await session.call_tool('avatar.inspect_placement', {},
                meta={'app.openrtc.fabric/callerIdentity': identity('default', 'malformed-result')})
            assert malformed.is_error
    print(json.dumps({'status': 'passed', 'transport': 'SDK stdio -> native Unix socket',
        'anonymousRejected': True, 'companionRejected': True,
        'structuredResultDelivered': True, 'malformedNativeResultRejected': True}))


if __name__ == '__main__':
    asyncio.run(scenario(json.load(sys.stdin)))
