"""Check a Hermes release for every private name Assistant uses.

`hermes_private_contract.json` lists them: each private import, and each
attribute Assistant reads or replaces on a private Hermes module. The private
import contract test keeps that list exact. The desktop runs this check before
it activates a Hermes release, and the contract tests run it against the
release they test, so a moved or renamed name stops the upgrade with its name
and the Assistant files that use it, instead of breaking a feature later.

The check reads source first, so a release whose optional extras are not
installed yet is checked the same way. Only when a module's source does not
show a name does it import that module: some Hermes modules bind names at import
time (tui_gateway.server takes its handlers from split modules).
"""
import ast
import json
import sys
from pathlib import Path


def module_file(root, module):
    path = Path(root).joinpath(*module.split('.'))
    for candidate in (path.with_suffix('.py'), path / '__init__.py'):
        if candidate.is_file():
            return candidate
    return None


def _top_level(body):
    """Statements that run at import time, including inside if/try blocks."""
    for node in body:
        yield node
        if isinstance(node, ast.If):
            yield from _top_level(node.body)
            yield from _top_level(node.orelse)
        elif isinstance(node, ast.Try):
            for block in (node.body, node.orelse, node.finalbody, *(h.body for h in node.handlers)):
                yield from _top_level(block)


def _bound_names(body):
    names = set()
    for node in _top_level(body):
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            names.add(node.name)
        elif isinstance(node, (ast.Assign, ast.AnnAssign, ast.AugAssign)):
            targets = node.targets if isinstance(node, ast.Assign) else [node.target]
            for target in targets:
                for item in ast.walk(target):
                    if isinstance(item, ast.Name):
                        names.add(item.id)
        elif isinstance(node, (ast.Import, ast.ImportFrom)):
            for alias in node.names:
                names.add((alias.asname or alias.name).split('.')[0])
    return names


def _class_names(node):
    names = _bound_names(node.body)
    for item in ast.walk(node):
        # Instance attributes: self.name = ... in any method.
        if (isinstance(item, ast.Attribute) and isinstance(item.ctx, ast.Store)
                and isinstance(item.value, ast.Name) and item.value.id == 'self'):
            names.add(item.attr)
    return names


_TREES = {}


def _tree(path):
    if path not in _TREES:
        _TREES[path] = ast.parse(path.read_text(encoding='utf-8', errors='replace'), filename=str(path))
    return _TREES[path]


def _imported_has(root, module, name):
    """Import `module` from `root` and look the name up; False when it cannot import."""
    import importlib
    if str(root) not in sys.path:
        sys.path.insert(0, str(root))
    try:
        value = importlib.import_module(module)
    except Exception:
        return False
    for part in name.split('.'):
        if not hasattr(value, part):
            return False
        value = getattr(value, part)
    return True


def defines(root, module, name):
    """True when `module` exists in `root` and, if given, defines `name`.

    `name` may be `Class.attribute`. A name that is a submodule also counts.
    """
    path = module_file(root, module)
    if path is None:
        return False
    if not name or (name.startswith('__') and name.endswith('__')):
        return True
    head, _, rest = name.partition('.')
    if not rest and module_file(root, f'{module}.{head}') is not None:
        return True
    tree = _tree(path)
    if head in _bound_names(tree.body):
        if not rest:
            return True
        for node in _top_level(tree.body):
            if isinstance(node, ast.ClassDef) and node.name == head and rest in _class_names(node):
                return True
    return _imported_has(root, module, name)


def moves(root):
    """Hermes' own table of moved modules (old name -> current name), if it has one.

    A moved module still imports through Hermes' compatibility finder, but only
    for as long as a supported release needs the old name. The adapter uses
    current names, so a release where it does not is reported.
    """
    path = Path(root) / 'hermes_agent' / 'compat' / 'moves.py'
    if not path.is_file():
        return {}
    for node in ast.parse(path.read_text(encoding='utf-8')).body:
        target = node.target if isinstance(node, ast.AnnAssign) else (node.targets[0] if isinstance(node, ast.Assign) else None)
        if isinstance(target, ast.Name) and target.id == 'MOVES':
            return ast.literal_eval(node.value)
    return {}


def missing(contract, root):
    """Names in the contract that this Hermes source does not define, or has moved."""
    unchecked = contract.get('unchecked', {})
    moved = moves(root)
    users = {}
    for kind in ('imports', 'attributes'):
        for entry in contract.get(kind, []):
            if entry in unchecked:
                continue
            path, module, name = entry.split('|')
            label = None
            if module in moved:
                label = f'{module} (moved to {moved[module]})'
            elif name and f'{module}.{name}' in moved:
                label = f'{module}.{name} (moved to {moved[module + "." + name]})'
            elif not defines(root, module, name):
                label = f'{module}.{name}' if name else module
                if module_file(root, module) is None:
                    label = f'{module} (module)'
            if label:
                users.setdefault(label, set()).add(Path(path).name)
    return [f"{label} (used by {', '.join(sorted(files))})" for label, files in sorted(users.items())]


def hermes_root():
    import importlib.util
    spec = importlib.util.find_spec('hermes_bootstrap')
    if spec is None or not spec.origin:
        raise SystemExit('Hermes source is not importable from this interpreter.')
    return Path(spec.origin).parent


def report(contract, root, version):
    """Raise SystemExit with the moved names, for the desktop's release check."""
    problems = missing(contract, root)
    if problems:
        raise SystemExit(f'Hermes {version} does not have {len(problems)} name(s) Avatar uses:\n  '
                         + '\n  '.join(problems))


if __name__ == '__main__':
    root = Path(sys.argv[2]) if len(sys.argv) > 2 else hermes_root()
    problems = missing(json.loads(Path(sys.argv[1]).read_text(encoding='utf-8')), root)
    print('\n'.join(problems) or 'All names present.')
    raise SystemExit(1 if problems else 0)
