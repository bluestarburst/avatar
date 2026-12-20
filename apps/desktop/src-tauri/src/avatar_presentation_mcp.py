"""Local native presentation adapter, launched only by Fabric's MCP owner.

No OS input, tool selection, agent loop, policy engine or retries live here.
Fabric supplies authenticated caller metadata; the native owner admits it.
"""
import asyncio
from contextlib import suppress
import json
import hashlib
import inspect
import os
from pathlib import Path
import sys

from mcp.server.lowlevel import Server
from mcp.server.stdio import stdio_server
import mcp.types as types

CALLER = 'app.openrtc.fabric/callerIdentity'
MAX_BYTES = 65536
# Qualified against the installed Hermes 0.21.5 MCP SDK. A changed SDK must
# pass transport qualification before this optional provider is enabled.
SOURCE_PINS = {
    'server': '535abc7e75b38586712a4030dffb4e8621414a82ac01761abc95ebb5147a36f9',
    'stdio': '2a3e73aee57056a05def81cbad210458437de97b4da0c9993325b19636bca9ec',
    'context': 'af8c9b53361f92df41cce529cc1c0360f66d25fd1f4c43925316534b0140fdf4',
    'types': '0d07007bf5052c5fe123d6f12addae8fdcd4eabfd2b3a2fd639c3a47675b7d98',
}


def qualify_sdk():
    import mcp.server.lowlevel.server as server
    import mcp.server.stdio as stdio
    import mcp.shared.context as context
    import mcp_types._types as sdk_types
    try:
        for name, module in {'server': server, 'stdio': stdio, 'context': context, 'types': sdk_types}.items():
            with Path(inspect.getsourcefile(module)).open('rb') as source:
                data = source.read(2 * 1024 * 1024 + 1)
            if len(data) > 2 * 1024 * 1024 or hashlib.sha256(data).hexdigest() != SOURCE_PINS[name]:
                return False
        return True
    except (OSError, TypeError, ValueError):
        return False


def tool(name, description, properties, required, read_only):
    return types.Tool(name=name, description=description,
        inputSchema={'type': 'object', 'properties': properties, 'required': required,
                     'additionalProperties': False},
        outputSchema={'type': 'object', 'additionalProperties': True},
        annotations=types.ToolAnnotations(readOnlyHint=read_only, destructiveHint=False,
            idempotentHint=True, openWorldHint=False))


TOOLS = [
    tool('avatar.inspect_placement', 'Inspect current native display/window/Dock support edges. '
        'Returns observation identity and global logical points, not capture pixels. No input or focus.', {}, [], True),
    tool('avatar.inspect_element', 'Observe a unique visible accessibility control in the actual window '
        'discovered by computer use. Ambiguity, clipping or occlusion requires a new observation. No input or focus.',
        {'windowID': {'type': 'integer', 'minimum': 1}, 'pid': {'type': 'integer', 'minimum': 1},
         'role': {'type': 'string', 'maxLength': 64}, 'label': {'type': 'string', 'minLength': 1, 'maxLength': 256}},
        ['windowID', 'pid', 'role', 'label'], True),
    tool('avatar.present', 'Move or attach Avatar, highlight or point at an observed native control, '
        'or clear guidance. Use a fresh placement observation and its exact epoch/display. '
        'Coordinates are display-relative logical points. Highlight/point require inspect_element targetID. '
        'Include a brief plain-text instruction for the person on move/attach/highlight/point. '
        'It expires with this presentation; refresh only after observing actual state. '
        'An accepted result does not prove a rendered VRM frame or any computer input. Manual placement has priority.',
        {'schemaVersion': {'const': 1}, 'ownerEpoch': {'type': 'string', 'maxLength': 128},
         'observationID': {'type': 'string', 'maxLength': 128}, 'commandID': {'type': 'string', 'maxLength': 128},
         'expiresAt': {'type': 'number', 'description': 'Unix seconds, at most 30 seconds ahead'},
         'operation': {'enum': ['move', 'attach', 'highlight', 'point', 'clear', 'release_manual']},
         'displayID': {'type': 'integer', 'minimum': 0}, 'windowID': {'type': 'integer', 'minimum': 1},
         'targetID': {'type': 'string', 'maxLength': 128}, 'fraction': {'type': 'number', 'minimum': 0, 'maximum': 1},
         'instruction': {'type': 'string', 'minLength': 1, 'maxLength': 512,
                         'description': 'Current plain-text step, at most 512 UTF-8 bytes, without control characters. Omit on clear/release_manual.'},
         'x': {'type': 'number'}, 'y': {'type': 'number'}},
        ['schemaVersion', 'ownerEpoch', 'observationID', 'commandID', 'expiresAt', 'operation', 'displayID'], False),
]


async def serve(socket_path, token):
    async def list_tools(_ctx, _params):
        return types.ListToolsResult(tools=TOOLS)

    async def call_tool(ctx, params):
        def failure(message):
            return types.CallToolResult(content=[types.TextContent(type='text', text=message)], isError=True)
        caller = (ctx.meta or {}).get(CALLER)
        if not isinstance(caller, str) or len(caller) > 1024 or not caller.startswith('assistant.native-hermes.v1:'):
            return failure('Native execution identity is unavailable; no presentation was dispatched.')
        if params.name not in {tool.name for tool in TOOLS} or not isinstance(params.arguments, dict):
            return failure('Unsupported presentation request.')
        if len(json.dumps(params.arguments).encode()) > 4096:
            return failure('Presentation arguments exceed 4 KiB.')
        writer = None
        try:
            async with asyncio.timeout(6):
                reader, writer = await asyncio.open_unix_connection(socket_path, limit=MAX_BYTES+1)
                frame = {'version': 1, 'token': token, 'callerIdentity': caller,
                         'tool': params.name, 'arguments': params.arguments}
                writer.write(json.dumps(frame, separators=(',', ':')).encode() + b'\n')
                await writer.drain()
                data = await reader.readline()
                if len(data) > MAX_BYTES or not data.endswith(b'\n'):
                    return failure('Native presentation result is unavailable; inspect state before another action.')
                result = json.loads(data)
                if not isinstance(result, dict):
                    return failure('Native presentation result is unavailable.')
                if 'error' in result:
                    error = result['error']
                    return failure(error if isinstance(error, str) and len(error) <= 512 else
                                   'Native presentation request was rejected; inspect current state.')
                if result.get('version') != 1 or not isinstance(result.get('result'), dict):
                    return failure('Native presentation outcome is unavailable; inspect current state.')
                value = result['result']
                return types.CallToolResult(content=[types.TextContent(type='text', text=json.dumps(value))],
                                            structuredContent=value, isError=value.get('status') in ('rejected', 'unsupported'))
        except (OSError, TimeoutError, ValueError):
            return failure('Native presentation outcome is unknown; inspect current state before another action.')
        finally:
            if writer:
                writer.close()
                with suppress(OSError):
                    await writer.wait_closed()

    server = Server('avatar-native-presentation', version='1.0.0', on_list_tools=list_tools, on_call_tool=call_tool)
    async with stdio_server() as (read, write):
        await server.run(read, write, server.create_initialization_options())


if __name__ == '__main__':
    if sys.platform != 'darwin' or len(sys.argv) != 2 or not Path(sys.argv[1]).is_absolute():
        raise SystemExit('Native Avatar presentation transport is unsupported.')
    if not qualify_sdk():
        raise SystemExit('Native Avatar presentation MCP SDK is unsupported.')
    token = os.environ.pop('AVATAR_PRESENTATION_TOKEN', '')
    if not token or len(token) > 128:
        raise SystemExit('Native Avatar presentation credential is unavailable.')
    asyncio.run(serve(sys.argv[1], token))
