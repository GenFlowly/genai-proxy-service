"""Fails when PyPI has this version of the library with other source than the checkout's: a version there is never
replaced, so the change would never be published. .github/workflows/publish-encoding-library.yml runs it."""
import hashlib
import io
import json
import pathlib
import sys
import tomllib
import urllib.error
import urllib.request
import zipfile

LIBRARY = pathlib.Path(__file__).resolve().parents[1]
INDEX = "https://pypi.org/pypi/{name}/{version}/json"


def fetch(url: str) -> bytes:
    with urllib.request.urlopen(url, timeout=60) as answer:  # an https address of the index
        return answer.read()


def published(name: str, version: str) -> dict[str, bytes] | None:
    """The modules in the version's wheel. None when the index doesn't have the version."""
    try:
        release = json.loads(fetch(INDEX.format(name=name, version=version)))
    except urllib.error.HTTPError as error:
        if error.code == 404:
            return None
        raise
    wheel = next(file for file in release["urls"] if file["packagetype"] == "bdist_wheel")
    content = fetch(wheel["url"])
    if hashlib.sha256(content).hexdigest() != wheel["digests"]["sha256"]:
        raise ValueError(f"{wheel['filename']} isn't the file the index names")
    with zipfile.ZipFile(io.BytesIO(content)) as files:
        return {path: files.read(path) for path in files.namelist() if path.endswith(".py")}


def source(library: pathlib.Path) -> dict[str, bytes]:
    root = library / "src"
    return {str(path.relative_to(root)): path.read_bytes() for path in sorted(root.rglob("*.py"))}


def main(library: pathlib.Path = LIBRARY) -> int:
    project = tomllib.loads((library / "pyproject.toml").read_text(encoding="utf-8"))["project"]
    there, here = published(project["name"], project["version"]), source(library)
    if there is None:
        print(f"{project['version']} is new")
        return 0
    changed = sorted(path for path in there.keys() | here.keys() if there.get(path) != here.get(path))
    if changed:
        print(f"::error file=encoding-library/pyproject.toml::PyPI has {project['version']} with other source "
              f"({len(changed)} files, {changed[0]} first). Raise the version, and say in README.md, section 10, what it changes.")
        return 1
    print(f"{project['version']} is published as it is here")
    return 0


if __name__ == "__main__":
    sys.exit(main())
