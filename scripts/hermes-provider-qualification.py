"""Opt-in native provider compatibility check. No credentials are copied or printed.

Configure the chosen connection with Hermes on a dedicated test home first.
The check exercises native authentication/resolution, streaming and the chosen
purpose's tool or image boundary. It does not certify OAuth expiry/revocation,
production conversation quality, billing limits, or the desktop approval path.
"""
import argparse
import asyncio
import json
import os
from pathlib import Path
import sys
import time


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--hermes-source', type=Path, required=True)
    parser.add_argument('--hermes-home', type=Path, required=True)
    parser.add_argument('--connection', required=True)
    parser.add_argument('--model', required=True)
    parser.add_argument('--purpose', choices=['conversation', 'planning', 'workers', 'vision', 'coding', 'research'], required=True)
    parser.add_argument('--output', type=Path, required=True)
    parser.add_argument('--live', action='store_true', help='Authorize inference using the configured connection')
    args = parser.parse_args()
    if not args.live:
        parser.error('Use --live to authorize this inference check; it may incur provider charges.')
    if not args.hermes_home.is_dir() or not (args.hermes_home / 'config.yaml').is_file():
        parser.error('Use an existing dedicated Hermes test home.')
    os.environ.update(HERMES_HOME=str(args.hermes_home.resolve()), ASSISTANT_HERMES_ROOT=str(args.hermes_home.resolve()))
    sys.path[:0] = [str(Path(__file__).parents[1] / 'apps/desktop/src-tauri/src'), str(args.hermes_source.resolve())]
    import hermes_models, hermes_team
    if args.connection not in hermes_models.CONNECTIONS:
        parser.error('Unknown managed connection')
    class Owner:
        role = 'companion'; tasks = set(); offers = {}; runtime = {'attached': {}}
    bridge = hermes_models.ModelsBridge(Owner())
    started = time.monotonic()
    ref = hermes_models.model_ref(hermes_models.CONNECTIONS[args.connection][0], args.model, args.connection)
    result = asyncio.run(bridge.request({'operation': 'validate', 'purpose': args.purpose, 'model': ref}))
    # Allowlist the output. Even upstream exception text is excluded.
    receipt = {'version': 1, 'purpose': args.purpose, 'model': ref, 'passed': result['status'] == 'ok',
        'elapsedSeconds': round(time.monotonic() - started, 3), 'identity': hermes_team.qualification_identity(),
        'teamQualified': False, 'credentialsExported': False}
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(receipt, indent=2) + '\n')
    print(json.dumps({'passed': receipt['passed'], 'elapsedSeconds': receipt['elapsedSeconds'], 'output': str(args.output)}))
    return 0 if receipt['passed'] else 1

if __name__ == '__main__':
    raise SystemExit(main())
