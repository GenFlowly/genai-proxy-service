"""Finds the calls that stop the event loop: a sync call inside an `async def` that reaches a database, a vendor, a
name lookup or a sleep, through as many of our own functions as it takes.

Read from the source, so a path no test runs is seen too. A call is followed through a function's own name, an
import, `module.function`, `self.method` and `Class(...).method`; one through any other object is not.
"""
import ast
import pathlib

ROOT = pathlib.Path(__file__).resolve().parent.parent
SOURCES = ((ROOT / "engine", ""), (ROOT / "hosts" / "cloud", ""), (ROOT / "ports", "ports."))

_METHODS = {
    "get_item", "put_item", "update_item", "delete_item", "batch_get_item", "batch_write_item",  # DynamoDB
    "transact_get_items", "transact_write_items",
    "get_object", "put_object", "head_object", "delete_object", "list_objects_v2", "get_paginator",  # S3
    "list_collections", "describe_collection", "has_collection", "upsert",  # Milvus
    "invoke",  # a model
    "embed_query", "embed_documents", "getaddrinfo", "gethostbyname",
}
# Common words: only on what is named like a table or a client.
_METHODS_OF = {
    "query": ("table", "client", "storage"), "scan": ("table",), "search": ("client",), "decrypt": ("kms",),
    "insert": ("client",), "delete": ("client", "store", "vectors"),
    "put": ("store",), "get": ("store",), "list": ("store",),  # generated files in S3
    "result": ("future", "submit"),  # a finished asyncio task answers at once
}
_FUNCTIONS = {"create_embeddings", "get_milvus_client", "get_embedding_model_for_customer", "urlopen"}
_OF_MODULE = {("time", "sleep"), ("requests", "get"), ("requests", "post"), ("requests", "request"),
              ("httpx", "get"), ("httpx", "post"), ("httpx", "request"), ("httpx", "stream"),
              ("subprocess", "run"), ("subprocess", "check_output")}
# What a host installs under these names reads its database, its key store or its index.
_BLOCKING_PORTS = {"search", "storage", "credentials", "blobs"}


class _Module:
    def __init__(self, name: str, path: pathlib.Path, source: str):
        self.name, self.path = name, path
        self.functions: dict[str, ast.FunctionDef] = {}
        self.methods: dict[tuple[str, str], ast.FunctionDef] = {}
        self.asyncs: list[tuple[str, ast.AsyncFunctionDef]] = []
        self.imports: dict[str, tuple[str, str]] = {}
        self.classes: set[str] = set()
        self._walk(ast.parse(source), "")

    def _walk(self, node, owner: str) -> None:
        for child in ast.iter_child_nodes(node):
            if isinstance(child, ast.ClassDef):
                self.classes.add(child.name)
                self._walk(child, child.name)
                continue
            if isinstance(child, ast.FunctionDef):
                if isinstance(node, ast.ClassDef):
                    self.methods[(node.name, child.name)] = child
                else:
                    self.functions[child.name] = child
            elif isinstance(child, ast.AsyncFunctionDef):
                self.asyncs.append((owner, child))
            elif isinstance(child, ast.Import):
                for alias in child.names:
                    self.imports[alias.asname or alias.name.split(".")[0]] = (alias.name if alias.asname else
                                                                              alias.name.split(".")[0], "")
            elif isinstance(child, ast.ImportFrom) and child.module and not child.level:
                for alias in child.names:
                    self.imports[alias.asname or alias.name] = (child.module, alias.name)
            self._walk(child, owner)


def _calls(function) -> list[ast.Call]:
    """The calls the function makes itself, but for awaited ones and those of functions defined in it."""
    found = []

    def walk(node, awaited=False):
        for child in ast.iter_child_nodes(node):
            if isinstance(child, (ast.FunctionDef, ast.AsyncFunctionDef, ast.Lambda, ast.ClassDef)):
                continue
            if isinstance(child, ast.Call) and not isinstance(node, ast.Await):
                found.append(child)
            walk(child)

    for statement in function.body:
        walk(ast.Module(body=[statement], type_ignores=[]))
    return found


def _host_objects(function) -> set[str]:
    """The names the function gives to a port that blocks."""
    names = set()
    for node in ast.walk(function):
        value = getattr(node, "value", None)
        if not isinstance(value, ast.Call) or ast.unparse(value.func) != "ports.installed" or not value.args:
            continue
        if getattr(value.args[0], "value", None) not in _BLOCKING_PORTS:
            continue
        targets = [node.target] if isinstance(node, ast.NamedExpr) else getattr(node, "targets", [])
        names |= {target.id for target in targets if isinstance(target, ast.Name)}
    return names


class Program:
    def __init__(self, sources: dict[str, tuple[pathlib.Path, str]] | None = None):
        """`sources`: module name -> (path, text); the engine's own when left out."""
        if sources is None:
            sources = {}
            for root, prefix in SOURCES:
                for path in sorted(root.rglob("*.py")):
                    parts = path.relative_to(root).with_suffix("").parts
                    name = prefix + ".".join(parts[:-1] if parts[-1] == "__init__" else parts)
                    sources[name.rstrip(".")] = (path.relative_to(ROOT), path.read_text())
        self.modules = {name: _Module(name, path, text) for name, (path, text) in sources.items()}
        self._known: dict[int, str | None] = {}

    def _target(self, module: _Module, owner: str, call: ast.Call):
        """(module, class, function) the call runs, when it is ours and sync."""
        func = call.func
        if isinstance(func, ast.Name):
            if func.id in module.functions:
                return module, "", module.functions[func.id]
            source, name = module.imports.get(func.id, ("", ""))
            other = self.modules.get(source)
            return (other, "", other.functions[name]) if other and name in other.functions else None
        if not isinstance(func, ast.Attribute):
            return None
        base = func.value
        if isinstance(base, ast.Name):
            if base.id in ("self", "cls") and (owner, func.attr) in module.methods:
                return module, owner, module.methods[(owner, func.attr)]
            source, name = module.imports.get(base.id, ("", ""))
            other = self.modules.get(f"{source}.{name}" if name else source)
            return (other, "", other.functions[func.attr]) if other and func.attr in other.functions else None
        if isinstance(base, ast.Call) and isinstance(base.func, ast.Name):
            source, name = module.imports.get(base.func.id, (module.name, base.func.id))
            other = self.modules.get(source)
            if other and (name, func.attr) in other.methods:
                return other, name, other.methods[(name, func.attr)]
        return None

    @staticmethod
    def _blocks_itself(call: ast.Call, host_objects: set[str]) -> bool:
        func = call.func
        if isinstance(func, ast.Name):
            return func.id in _FUNCTIONS
        if not isinstance(func, ast.Attribute):
            return False
        base = ast.unparse(func.value)
        if base in host_objects or func.attr in _METHODS or func.attr in _FUNCTIONS or (base, func.attr) in _OF_MODULE:
            return True
        return any(word in base.split("(")[0].lower() for word in _METHODS_OF.get(func.attr, ()))

    def _reaches(self, module: _Module, owner: str, function) -> str | None:
        """The blocking call a sync function ends in, None when there is none."""
        key = id(function)
        if key in self._known:
            return self._known[key]
        self._known[key] = None  # a recursive call adds nothing
        hosts = _host_objects(function)
        for call in _calls(function):
            if self._blocks_itself(call, hosts):
                self._known[key] = ast.unparse(call.func)
                break
            target = self._target(module, owner, call)
            if target and (found := self._reaches(*target)):
                self._known[key] = found
                break
        return self._known[key]

    def on_the_loop(self) -> dict[str, str]:
        """{"file::async function::call": the blocking call it ends in}"""
        found = {}
        for module in self.modules.values():
            for owner, function in module.asyncs:
                hosts = _host_objects(function)
                for call in _calls(function):
                    target = self._target(module, owner, call)
                    end = (ast.unparse(call.func) if self._blocks_itself(call, hosts)
                           else self._reaches(*target) if target else None)
                    if end:
                        found[f"{module.path}::{function.name}::{ast.unparse(call.func)}"] = end
        return found
