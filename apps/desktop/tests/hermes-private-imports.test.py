"""Assistant's Hermes adapter may use only what Hermes publishes, or what it lists.

The published list is `hermes_cli/data/plugin_api.json` in the pinned Hermes
source. Its rule: a `module` entry allows that module and its public names; a
`module:Name` entry allows that one name.

Everything else is private coupling, listed in
`apps/desktop/src-tauri/src/hermes_private_contract.json`:

- `imports`: each private import, as "file|module|name";
- `attributes`: each attribute the adapter reads or replaces on an imported
  private Hermes module (`server._sessions`, `tools.build_tool_complete = ...`).

The lists are exact. A new private use fails, and an entry whose use is gone
fails, so the lists shrink as the coupling does and cannot hide a regression.
Every listed name must exist in the release under test
(`hermes_contract_check.py`, which the desktop also runs before it activates a
release), so an upgrade names each moved name and the files that use it.

Scanned: Python in `apps/desktop/src-tauri/src` and the bundled plugins (also
Python source held in their string constants), Rust string literals in
`apps/desktop/src-tauri/src` (the adapter embeds Python), and TypeScript in
`packages/adapters/src`. Attributes are read from Python files only.
"""
import ast
import importlib.util
import json
import os
import re
import sys
import tempfile
import unittest
from pathlib import Path


SOURCE = os.environ.get("ASSISTANT_TEST_HERMES_SOURCE")
REPO = Path(__file__).resolve().parents[3]
CONTRACT = REPO / "apps/desktop/src-tauri/src/hermes_private_contract.json"
CHECKER = REPO / "apps/desktop/src-tauri/src/hermes_contract_check.py"

FROM_IMPORT = re.compile(r"\bfrom\s+([A-Za-z_][\w.]*)\s+import\s+([\w_, ()*]+)")
PLAIN_IMPORT = re.compile(r"\bimport\s+([A-Za-z_][\w.]*)")


def hermes_top_level(source: Path) -> set:
    """Top-level names Hermes ships: its root modules and packages."""
    names = set()
    for entry in source.iterdir():
        if entry.is_file() and entry.suffix == ".py":
            names.add(entry.stem)
        elif entry.is_dir() and (entry / "__init__.py").exists():
            names.add(entry.name)
    return names


def published_api(source: Path):
    catalog = json.loads((source / "hermes_cli/data/plugin_api.json").read_text(encoding="utf-8-sig"))
    entries = {entry for group in catalog["groups"] for entry in group["entries"]}
    modules = {entry for entry in entries if ":" not in entry}
    names = {entry for entry in entries if ":" in entry}
    return modules, names


def is_published(modules: set, names: set, module: str, name: str) -> bool:
    if name and (f"{module}:{name}" in names or f"{module}.{name}" in modules):
        return True
    if module in modules:
        return not name or not name.startswith("_")
    return False


def python_trees(path: Path):
    """The file's syntax tree, and those of the Python programs in its string constants."""
    tree = ast.parse(path.read_text(encoding="utf-8", errors="replace"), filename=str(path))
    trees = [tree]
    for node in ast.walk(tree):
        if isinstance(node, ast.Constant) and isinstance(node.value, str) and "import " in node.value:
            try:
                trees.append(ast.parse(node.value))
            except SyntaxError:
                pass
    return trees


def python_imports(path: Path):
    """(module, name, line) for each absolute import in a Python file. `name` is "" for `import module`."""
    found = []
    for tree in python_trees(path):
        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                found += [(alias.name, "", node.lineno) for alias in node.names]
            elif isinstance(node, ast.ImportFrom) and not node.level and node.module:
                found += [(node.module, alias.name, node.lineno) for alias in node.names]
    return found


def python_attributes(path: Path, is_module):
    """(module, attribute) for each attribute used on an imported Hermes module.

    A name bound by `import a.b as x`, `from a import b` (when `a.b` is a
    module) or `import a` is followed through its scope; each `x.attr` is
    recorded. `is_module(name)` says whether a dotted name is a Hermes module.
    """
    found = set()

    def bindings(statements):
        bound = {}
        for node in statements:
            for item in ast.walk(node) if not isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef, ast.Lambda)) else ():
                if isinstance(item, ast.Import):
                    for alias in item.names:
                        if alias.asname and is_module(alias.name):
                            bound[alias.asname] = alias.name
                        elif not alias.asname and is_module(alias.name.split(".")[0]):
                            bound[alias.name.split(".")[0]] = alias.name.split(".")[0]
                elif isinstance(item, ast.ImportFrom) and not item.level and item.module:
                    for alias in item.names:
                        if is_module(f"{item.module}.{alias.name}"):
                            bound[alias.asname or alias.name] = f"{item.module}.{alias.name}"
        return bound

    def loop_names(statements):
        # `for name in ('a', 'b'): getattr(module, name)` reaches each listed name.
        names = {}
        for node in statements:
            for item in ast.walk(node) if not isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef, ast.Lambda)) else ():
                if isinstance(item, (ast.For, ast.comprehension)) and isinstance(item.target, ast.Name) \
                        and isinstance(item.iter, (ast.Tuple, ast.List)) \
                        and all(isinstance(e, ast.Constant) and isinstance(e.value, str) for e in item.iter.elts):
                    names.setdefault(item.target.id, set()).update(e.value for e in item.iter.elts)
        return names

    def visit(node, scope, loops):
        body = getattr(node, "body", None)
        if isinstance(node, (ast.Module, ast.FunctionDef, ast.AsyncFunctionDef)) and isinstance(body, list):
            scope = {**scope, **bindings(body)}
            loops = {**loops, **loop_names(body)}
        for child in ast.iter_child_nodes(node):
            if isinstance(child, ast.Attribute) and isinstance(child.value, ast.Name) and child.value.id in scope:
                found.add((scope[child.value.id], child.attr))
            if isinstance(child, ast.Call) and isinstance(child.func, ast.Name) \
                    and child.func.id in ("getattr", "setattr", "hasattr") and len(child.args) >= 2 \
                    and isinstance(child.args[0], ast.Name) and child.args[0].id in scope:
                name = child.args[1]
                if isinstance(name, ast.Constant) and isinstance(name.value, str):
                    found.add((scope[child.args[0].id], name.value))
                elif isinstance(name, ast.Name):
                    found.update((scope[child.args[0].id], value) for value in loops.get(name.id, ()))
            visit(child, scope, loops)

    for tree in python_trees(path):
        visit(tree, {}, {})
    return found


def text_imports(path: Path):
    """The same pairs, read from Python embedded in a Rust or TypeScript string.

    Only `from x import y` and `import x` are matched, and `//` comment lines are
    skipped. Embedded snippets are not parsed as a whole because they are often
    fragments with format placeholders.
    """
    found = []
    text = path.read_text(encoding="utf-8", errors="replace")
    # Rust string literals spell line breaks as `\n`.
    text = text.replace("\\n", "\n").replace("\\t", " ")
    for number, line in enumerate(text.splitlines(), 1):
        if line.lstrip().startswith("//"):
            continue
        for match in FROM_IMPORT.finditer(line):
            for name in match.group(2).replace("(", "").replace(")", "").split(","):
                name = name.strip().split(" ")[0]
                if name:
                    found.append((match.group(1), name, number))
        # The `import` inside a `from ... import` clause is not a second import.
        for match in PLAIN_IMPORT.finditer(FROM_IMPORT.sub(" ", line)):
            found.append((match.group(1), "", number))
    return found


def adapter_files(repo: Path):
    python = sorted((repo / "apps/desktop/src-tauri/src").glob("*.py"))
    python += sorted((repo / "apps/desktop/src-tauri/resources/hermes-plugins").rglob("*.py"))
    rust = sorted((repo / "apps/desktop/src-tauri/src").rglob("*.rs"))
    typescript = sorted((repo / "packages/adapters/src").rglob("*.ts"))
    return ([(p, python_imports) for p in python]
            + [(p, text_imports) for p in rust]
            + [(p, text_imports) for p in typescript])


def private_attributes(repo: Path, source: Path):
    """Every attribute used on a private Hermes module, as "file|module|attribute" strings."""
    top = hermes_top_level(source)
    modules, names = published_api(source)

    def is_module(name):
        return name.split(".")[0] in top and (
            (source / Path(*name.split("."))).with_suffix(".py").is_file()
            or (source / Path(*name.split(".")) / "__init__.py").is_file())

    found = set()
    for path, reader in adapter_files(repo):
        if reader is not python_imports:
            continue
        for module, attribute in python_attributes(path, is_module):
            if is_published(modules, names, module, attribute):
                continue
            found.add(f"{path.relative_to(repo).as_posix()}|{module}|{attribute}")
    return found


def load_checker():
    spec = importlib.util.spec_from_file_location("hermes_contract_check", CHECKER)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def private_imports(repo: Path, source: Path):
    """Every private Hermes import in the adapter, as "file|module|name" strings."""
    top = hermes_top_level(source)
    modules, names = published_api(source)
    found = set()
    for path, reader in adapter_files(repo):
        for module, name, _line in reader(path):
            if module.split(".")[0] not in top or is_published(modules, names, module, name):
                continue
            relative = path.relative_to(repo).as_posix()
            found.add(f"{relative}|{module}|{name}")
    return found


class PrivateHermesImports(unittest.TestCase):
    def setUp(self):
        self.assertTrue(SOURCE, "ASSISTANT_TEST_HERMES_SOURCE must name the pinned Hermes source")
        self.source = Path(SOURCE)

    def test_scanner_separates_published_from_private(self):
        modules, names = published_api(self.source)
        public_module = sorted(modules)[0]
        self.assertTrue(is_published(modules, names, public_module, ""))
        self.assertTrue(is_published(modules, names, public_module, "public_name"))
        self.assertFalse(is_published(modules, names, public_module, "_private_name"))
        self.assertFalse(is_published(modules, names, "hermes_cli.not_published_here", "x"))
        if names:
            module, _, name = sorted(names)[0].partition(":")
            self.assertTrue(is_published(modules, names, module, name))
            self.assertFalse(is_published(modules, names, module, name + "_other"))

    def test_scanner_reads_python_and_embedded_text(self):
        top = hermes_top_level(self.source)
        self.assertIn("hermes_cli", top)
        with tempfile.TemporaryDirectory(prefix="assistant-private-import-") as scratch:
            fixture = Path(scratch) / "fixture.py"
            fixture.write_text(
                "from hermes_cli.plugins import get_plugin_manager\n"
                "from . import sibling\n"
                "import os\n",
                encoding="utf-8",
            )
            self.assertEqual(
                [(m, n) for m, n, _ in python_imports(fixture)],
                [("hermes_cli.plugins", "get_plugin_manager"), ("os", "")],
            )
            embedded = Path(scratch) / "embedded.rs"
            embedded.write_text(
                '// from hermes_cli.commented import ignored\n'
                'let script = "from hermes_cli.backup import run_backup\\nimport os";\n',
                encoding="utf-8",
            )
            self.assertEqual(
                [(m, n) for m, n, _ in text_imports(embedded)],
                [("hermes_cli.backup", "run_backup"), ("os", "")],
            )
            patched = Path(scratch) / "patched.py"
            patched.write_text(
                "def guard():\n"
                "    from agent import auxiliary_client as native\n"
                "    for name in ('_first', '_second'):\n"
                "        setattr(native, name, getattr(native, name))\n"
                "    native._third = hasattr(native, '_fourth')\n",
                encoding="utf-8",
            )
            self.assertEqual(
                python_attributes(patched, lambda name: name.startswith("agent")),
                {("agent.auxiliary_client", name) for name in ("_first", "_second", "_third", "_fourth")},
            )

    def assert_exact(self, kind, found):
        listed = set(json.loads(CONTRACT.read_text(encoding="utf-8"))[kind])
        new, stale = sorted(found - listed), sorted(listed - found)
        self.assertFalse(
            new,
            f"Private Hermes {kind} that are not in plugin_api.json (use the public edge, "
            f"or the owner must approve adding them to hermes_private_contract.json):\n  " + "\n  ".join(new[:40]),
        )
        self.assertFalse(
            stale,
            f"These {kind} entries no longer appear in the adapter. Remove them from "
            "hermes_private_contract.json so the list keeps shrinking:\n  " + "\n  ".join(stale[:40]),
        )

    def test_private_imports_are_exactly_the_listed_ones(self):
        self.assert_exact("imports", private_imports(REPO, self.source))

    def test_private_attributes_are_exactly_the_listed_ones(self):
        self.assert_exact("attributes", private_attributes(REPO, self.source))

    def test_unchecked_entries_are_listed_and_explained(self):
        contract = json.loads(CONTRACT.read_text(encoding="utf-8"))
        listed = set(contract["imports"]) | set(contract["attributes"])
        for entry, reason in contract.get("unchecked", {}).items():
            self.assertIn(entry, listed)
            self.assertTrue(isinstance(reason, str) and reason.strip(), entry)

    def test_every_listed_name_exists_in_this_release(self):
        checker = load_checker()
        problems = checker.missing(json.loads(CONTRACT.read_text(encoding="utf-8")), self.source)
        self.assertFalse(problems, "This Hermes release does not define names the adapter uses:\n  "
                         + "\n  ".join(problems))

    def test_checker_reads_source_before_importing(self):
        checker = load_checker()
        with tempfile.TemporaryDirectory(prefix="assistant-contract-check-") as scratch:
            root = Path(scratch)
            package = root / "assistant_fixture_pkg"
            package.mkdir()
            (package / "__init__.py").write_text("", encoding="utf-8")
            (package / "mod.py").write_text(
                "raise RuntimeError('names in the source are found without importing')\n"
                "try:\n    import sounddevice as _sd\nexcept ImportError:\n    _sd = None\n"
                "def public(): pass\n_private = 1\n"
                "class Recorder:\n    def start(self):\n        self._frames = []\n",
                encoding="utf-8",
            )
            (package / "late.py").write_text("globals()['bound_at_import'] = 1\n", encoding="utf-8")
            self.addCleanup(lambda: [sys.modules.pop(name, None) for name in list(sys.modules)
                                     if name.startswith("assistant_fixture_pkg")])
            for name in ("", "__file__", "public", "_private", "_sd", "Recorder.start", "Recorder._frames"):
                self.assertTrue(checker.defines(root, "assistant_fixture_pkg.mod", name), name)
            self.assertTrue(checker.defines(root, "assistant_fixture_pkg", "mod"))
            self.assertTrue(checker.defines(root, "assistant_fixture_pkg.late", "bound_at_import"))
            for module, name in (("assistant_fixture_pkg.mod", "gone"), ("assistant_fixture_pkg.mod", "Recorder.gone"),
                                 ("assistant_fixture_pkg.late", "gone"), ("assistant_fixture_pkg.moved", "")):
                self.assertFalse(checker.defines(root, module, name), (module, name))
            contract = {"imports": ["a.py|assistant_fixture_pkg.mod|gone", "b.py|assistant_fixture_pkg.mod|gone",
                                    "a.py|assistant_fixture_pkg.mod|public"],
                        "attributes": ["c.py|assistant_fixture_pkg.moved|x"],
                        "unchecked": {"b.py|assistant_fixture_pkg.mod|gone": "fixture"}}
            self.assertEqual(checker.missing(contract, root),
                             ["assistant_fixture_pkg.mod.gone (used by a.py)",
                              "assistant_fixture_pkg.moved (module) (used by c.py)"])
            # A module in Hermes' own move table is reported even though its old name still imports.
            (root / "hermes_agent/compat").mkdir(parents=True)
            (root / "hermes_agent/compat/moves.py").write_text(
                'MOVES: dict[str, str] = {\n    "assistant_fixture_pkg.mod": "assistant_fixture_pkg.late",\n}\n',
                encoding="utf-8")
            self.assertEqual(checker.missing({"imports": ["a.py|assistant_fixture_pkg.mod|public"]}, root),
                             ["assistant_fixture_pkg.mod (moved to assistant_fixture_pkg.late) (used by a.py)"])


if __name__ == "__main__":
    unittest.main()
