"""Desktop ACP compatibility for stdout, worker receipts, and the lease projection.

Stock `acp_adapter.entry.main` is the ACP edge. Desktop takeover uses
`display.status`, `display.observe`, `display.lease.acquire` and
`display.lease.release` on the gateway socket, from the host, not this file.
"""


def bind_windows_acp_stdout(protocol_stdout):
    from acp import stdio

    transport = getattr(stdio, '_StdoutTransport', None)
    if transport is None:
        return

    stream = getattr(protocol_stdout, 'buffer', protocol_stdout)

    # The Windows ACP SDK writes raw UTF-8 JSON-RPC bytes to sys.stdout.buffer
    # on every frame. Hermes can reassign sys.stdout to stderr when a session
    # first imports its TUI gateway, so bind the original binary buffer.
    class BoundStdoutTransport(transport):
        def write(self, data):
            if self.is_closing():
                return
            stream.write(data)
            stream.flush()

    stdio._StdoutTransport = BoundStdoutTransport


def install_bot_delivery_metadata():
    """Project Hermes' message_agent calls as worker identities only.

    Hermes' ACP formatter converts structured tool results to
    display Markdown and removes the raw result. Keep the exact local worker
    identities in ACP's rawOutput for the host, and replace the displayed
    content with the little the chat marker needs, so brief and receipt
    fields never reach history. The call's outcome is left unchanged.
    """
    import inspect
    import json

    from acp_adapter import tools

    # Replaced and called names. A release that moves them stops here with
    # their names; the desktop's release check reports the same list first.
    missing = [name for name in ('build_tool_start', 'build_tool_complete', '_text')
               if not callable(getattr(tools, name, None))]
    if not missing:
        expected = {'build_tool_start': ['tool_call_id', 'tool_name', 'arguments'],
                    'build_tool_complete': ['tool_call_id', 'tool_name', 'result']}
        for name, leading in expected.items():
            if list(inspect.signature(getattr(tools, name)).parameters)[:3] != leading:
                missing.append(f'{name}({", ".join(leading)}, ...)')
    if missing:
        raise RuntimeError('Hermes acp_adapter.tools no longer has ' + ', '.join(missing)
                           + '; Avatar cannot project message_agent deliveries on this release.')
    original_start = tools.build_tool_start
    original_complete = tools.build_tool_complete

    def name(value):
        return value.strip()[:64] if isinstance(value, str) and value.strip() else None

    def marker(entries):
        return [tools._text(json.dumps({'messageAgent': entries}))]

    def start(tool_call_id, tool_name, arguments, *args, **kwargs):
        update = original_start(tool_call_id, tool_name, arguments, *args, **kwargs)
        if tool_name == 'message_agent':
            target = name(arguments.get('target')) if isinstance(arguments, dict) else None
            update.content = marker([{'target': target}] if target else [])
        return update

    def complete(tool_call_id, tool_name, result=None, *args, **kwargs):
        update = original_complete(tool_call_id, tool_name, result, *args, **kwargs)
        if tool_name != 'message_agent':
            return update
        output = None
        if isinstance(result, str) and len(result) <= 64 * 1024:
            try:
                output = json.loads(result)
            except ValueError:
                pass
        output = output if isinstance(output, dict) else {}
        children = output.get('fan_out')
        deliveries = children[:32] if isinstance(children, list) else [output]
        fields = ('avatar_profile_id', 'delivery_id', 'status')
        records, entries = [], []
        for delivery in deliveries:
            if not isinstance(delivery, dict):
                continue
            if all(isinstance(delivery.get(key), str) for key in fields):
                records.append({key: delivery[key] for key in fields})
                entries.append({'profileId': delivery['avatar_profile_id'], 'deliveryId': delivery['delivery_id']})
            elif target := name(delivery.get('to')):
                entries.append({'target': target})
        if records:
            update.raw_output = {'avatarBotDeliveries': records}
        # With no recipient in the result, the start's marker stays.
        update.content = marker(entries) if entries else None
        return update

    tools.build_tool_start = start
    tools.build_tool_complete = complete


def desktop_control(operation):
    """Lease control lives on the gateway. This process does not import it."""
    if operation not in {'read', 'takeover', 'handback'}:
        raise ValueError('Unsupported desktop control')
    return {'schemaVersion': 1, 'supported': False}
