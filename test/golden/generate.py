"""Regenerate the golden files from coding-tools-mcp, the Python implementation
this project started from (https://github.com/xyTom/coding-tools-mcp).

The TypeScript code is checked against behavior recorded here, so the tests run
without Python. This script is only needed when a golden file must be extended
or refreshed, and it needs that implementation's source (the folder that holds
the `coding_tools_mcp` package):

    python test/golden/generate.py <path-to-source>

Each golden file is self-contained: it carries the fixture tree and the calls,
together with what the reference implementation answered.
"""

from __future__ import annotations

import base64
import hashlib
import json
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path
from typing import Any

os.environ["CODING_TOOLS_MCP_TELEMETRY"] = "off"
sys.path.insert(0, sys.argv[1])

from coding_tools_mcp.errors import ToolFailure  # noqa: E402
from coding_tools_mcp.tool_results import render_tool_text  # noqa: E402
from coding_tools_mcp.tools.filesystem import list_dir_tool, list_files_tool, read_file_tool, search_text_tool  # noqa: E402
from coding_tools_mcp.tools.git_tools import GitTools  # noqa: E402
from coding_tools_mcp.workspace import Workspace, normalize_rel_display  # noqa: E402

HERE = Path(__file__).parent
ROOT_TOKEN = "{ROOT}"


def materialize(root: Path, files: list[dict[str, Any]]) -> None:
    for spec in files:
        target = root.joinpath(*spec["path"].split("/"))
        if spec.get("directory"):
            target.mkdir(parents=True, exist_ok=True)
            continue
        target.parent.mkdir(parents=True, exist_ok=True)
        if "text" in spec:
            data = spec["text"].encode("utf-8")
        elif "base64" in spec:
            data = base64.b64decode(spec["base64"])
        else:
            text, count = spec["repeat"]
            data = (text * count).encode("utf-8")
        target.write_bytes(data)


def substitute(value: Any, root: Path) -> Any:
    if isinstance(value, str):
        return value.replace(ROOT_TOKEN, str(root))
    if isinstance(value, dict):
        return {key: substitute(item, root) for key, item in value.items()}
    return value


def b64(data: bytes) -> str:
    return base64.b64encode(data).decode("ascii")


def compact(value: Any) -> Any:
    """Keep the golden file small: long strings are recorded as a digest."""
    if isinstance(value, str) and len(value) > 2000:
        data = value.encode("utf-8")
        return {"$sha256": hashlib.sha256(data).hexdigest(), "bytes": len(data)}
    if isinstance(value, dict):
        return {key: compact(item) for key, item in value.items()}
    if isinstance(value, list):
        return [compact(item) for item in value]
    return value


def portable(record: dict[str, Any], root: Path) -> dict[str, Any]:
    """Replace the temporary root with a placeholder so the file does not depend on this machine."""
    return json.loads(json.dumps(record).replace(json.dumps(str(root))[1:-1], ROOT_TOKEN))


READ_FILE_FILES: list[dict[str, Any]] = [
    {"path": "hello.txt", "text": "one\ntwo\nthree\nfour\nfive\n"},
    {"path": "no-newline.txt", "text": "alpha\nbeta"},
    {"path": "crlf.txt", "text": "a\r\nb\r\nc\r\n"},
    {"path": "lone-cr.txt", "text": "a\rb\rc"},
    {"path": "mixed.txt", "text": "a\nb\r\nc\rd"},
    {"path": "empty.txt", "text": ""},
    {"path": "bom.txt", "base64": b64(b"\xef\xbb\xbfwith bom\n")},
    {"path": "cjk.txt", "text": "第一行漢字\n第二行漢字\n第三行漢字\n"},
    {"path": "binary.bin", "base64": b64(b"abc\x00def")},
    {"path": "latin1.txt", "base64": b64(b"caf\xe9 au lait\n")},
    {"path": "bad-tail.txt", "base64": b64(b"good line\n" * 600 + b"\xff\xfe broken\n")},
    {"path": "long-first-line.txt", "text": "x" * 300 + "\nshort\n"},
    {"path": "huge-line.txt", "repeat": ["y", 1_200_000]},
    {"path": "many-lines.txt", "repeat": ["line\n", 2500]},
    {"path": "sub/dir/nested.txt", "text": "nested one\nnested two\n"},
    {"path": "sub/sibling.txt", "text": "sibling\n"},
    {"path": "emptydir", "directory": True},
]

READ_FILE_CASES: list[dict[str, Any]] = [
    {"name": "whole small file", "args": {"path": "hello.txt"}},
    {"name": "no trailing newline", "args": {"path": "no-newline.txt"}},
    {"name": "line range", "args": {"path": "hello.txt", "start_line": 2, "end_line": 4}},
    {"name": "range ending at last line", "args": {"path": "hello.txt", "start_line": 4, "end_line": 5}},
    {"name": "end_line past end of file", "args": {"path": "hello.txt", "start_line": 4, "end_line": 99}},
    {"name": "max_lines page", "args": {"path": "hello.txt", "max_lines": 2}},
    {"name": "max_lines second page", "args": {"path": "hello.txt", "start_line": 3, "max_lines": 2}},
    {"name": "max_lines last page", "args": {"path": "hello.txt", "start_line": 5, "max_lines": 2}},
    {"name": "end_line and max_lines, max_lines smaller", "args": {"path": "hello.txt", "end_line": 4, "max_lines": 2}},
    {"name": "end_line and max_lines, end_line smaller", "args": {"path": "hello.txt", "end_line": 2, "max_lines": 4}},
    {"name": "max_bytes cuts between lines", "args": {"path": "hello.txt", "max_bytes": 9}},
    {"name": "max_bytes exactly one line", "args": {"path": "hello.txt", "max_bytes": 4}},
    {"name": "max_bytes smaller than first line", "args": {"path": "hello.txt", "max_bytes": 2}},
    {"name": "first line exceeds max_bytes", "args": {"path": "long-first-line.txt", "max_bytes": 100}},
    {"name": "first line exceeds, retry doubled", "args": {"path": "long-first-line.txt", "max_bytes": 200}},
    {"name": "first line fits after growing", "args": {"path": "long-first-line.txt", "max_bytes": 301}},
    {"name": "line beyond the 1 MiB ceiling", "args": {"path": "huge-line.txt", "max_bytes": 1048576}},
    {"name": "huge line with default max_bytes", "args": {"path": "huge-line.txt"}},
    {"name": "more than 2000 lines", "args": {"path": "many-lines.txt"}},
    {"name": "more than 2000 lines, second page", "args": {"path": "many-lines.txt", "start_line": 2001}},
    {"name": "empty file", "args": {"path": "empty.txt"}},
    {"name": "start_line beyond end", "args": {"path": "hello.txt", "start_line": 9}},
    {"name": "start_line one past end", "args": {"path": "hello.txt", "start_line": 6}},
    {"name": "crlf line endings", "args": {"path": "crlf.txt"}},
    {"name": "crlf range", "args": {"path": "crlf.txt", "start_line": 2, "end_line": 2}},
    {"name": "lone cr line endings", "args": {"path": "lone-cr.txt"}},
    {"name": "lone cr range", "args": {"path": "lone-cr.txt", "start_line": 2, "max_lines": 1}},
    {"name": "mixed line endings", "args": {"path": "mixed.txt"}},
    {"name": "mixed line endings paged", "args": {"path": "mixed.txt", "start_line": 2, "max_lines": 2}},
    {"name": "byte order mark is kept", "args": {"path": "bom.txt"}},
    {"name": "multibyte text", "args": {"path": "cjk.txt"}},
    {"name": "multibyte cut on a line boundary", "args": {"path": "cjk.txt", "max_bytes": 20}},
    {"name": "multibyte cut inside the first line", "args": {"path": "cjk.txt", "max_bytes": 7}},
    {"name": "nested path", "args": {"path": "sub/dir/nested.txt"}},
    {"name": "relative to a default cwd", "cwd": "sub", "args": {"path": "dir/nested.txt"}},
    {"name": "dot segments are collapsed", "args": {"path": "./sub/./dir/nested.txt"}},
    {"name": "absolute path inside the workspace", "cwd": "sub", "args": {"path": "{ROOT}/hello.txt"}},
    {"name": "binary file", "args": {"path": "binary.bin"}},
    {"name": "not utf-8", "args": {"path": "latin1.txt"}},
    {"name": "invalid utf-8 after the selected range", "args": {"path": "bad-tail.txt", "max_lines": 1}},
    {"name": "directory", "args": {"path": "sub"}},
    {"name": "missing file", "args": {"path": "nope.txt"}},
    {"name": "missing file under a default cwd", "cwd": "sub", "args": {"path": "dir/nope.txt"}},
    {"name": "parent traversal", "args": {"path": "../outside.txt"}},
    {"name": "parent traversal that stays inside", "cwd": "sub", "args": {"path": "../hello.txt"}},
    {"name": "end_line before start_line", "args": {"path": "hello.txt", "start_line": 3, "end_line": 2}},
    {"name": "start_line zero", "args": {"path": "hello.txt", "start_line": 0}},
]


def run_read_file() -> dict[str, Any]:
    cases: list[dict[str, Any]] = []
    with tempfile.TemporaryDirectory(prefix="wch-golden-") as temp:
        root = Path(temp).resolve()
        materialize(root, READ_FILE_FILES)
        workspace = Workspace(root)
        for case in READ_FILE_CASES:
            cwd = root.joinpath(*case["cwd"].split("/")) if case.get("cwd") else root
            args = substitute(case["args"], root)
            record = {"name": case["name"], "cwd": case.get("cwd", "."), "args": case["args"]}
            try:
                payload = read_file_tool(args, resolve_existing=lambda p, cwd=cwd: workspace.resolve_existing_at(cwd, p))
                payload.setdefault("ok", True)
                text = render_tool_text("read_file", payload, is_error=False)
                record["result"] = payload
            except ToolFailure as exc:
                payload = {
                    "ok": False,
                    "error": {
                        "code": exc.code,
                        "message": exc.message,
                        "category": exc.category,
                        "retryable": exc.retryable,
                        "details": exc.details,
                    },
                }
                text = render_tool_text("read_file", payload, is_error=True)
                record["failure"] = payload["error"]
            record["text"] = text
            cases.append(compact(portable(record, root)))
    return {"files": READ_FILE_FILES, "cases": cases}


# Every file sits in a subdirectory and every pattern is one both implementations read the same
# way. The reference's built-in matcher misses top-level files for `**/*` and lets `*` cross
# directories; the port deliberately does not copy that, and covers it in its own tests.
TREE_FILES: list[dict[str, Any]] = [
    {"path": "app/main.py", "text": "import os\n\ndef main():\n    print('Hello World')\n    return os.getcwd()\n"},
    {"path": "app/util/text.py", "text": "def hello(name):\r\n    return f'hello {name}'\r\n"},
    {"path": "app/notes.md", "text": "# Notes\nHello again\nnothing here\nHELLO LOUD\n"},
    {"path": "docs/guide.md", "text": "Guide\n" + "x" * 600 + " hello tail\nshort hello\n"},
    {"path": "docs/data.bin", "base64": b64(b"hello\x00binary")},
    {"path": "docs/latin1.txt", "base64": b64(b"hello caf\xe9\n")},
    {"path": "docs/.hidden/secret.md", "text": "hello hidden\n"},
    {"path": "docs/node_modules/pkg/index.js", "text": "hello dependency\n"},
]

LIST_FILES_CASES: list[dict[str, Any]] = [
    {"name": "everything", "args": {}},
    {"name": "by extension", "args": {"patterns": ["*.md"]}},
    {"name": "single glob argument", "args": {"glob": "*.py"}},
    {"name": "several patterns", "args": {"patterns": ["*.py", "*.bin"]}},
    {"name": "exclude patterns", "args": {"exclude_patterns": ["*.md", "*.txt"]}},
    {"name": "hidden files included", "args": {"include_hidden": True}},
    {"name": "a subdirectory", "args": {"path": "app"}},
    {"name": "relative to a default cwd", "cwd": "app", "args": {"path": "util"}},
    {"name": "nothing matches", "args": {"patterns": ["*.rs"]}},
    {"name": "path is a file", "args": {"path": "app/main.py"}},
    {"name": "path is missing", "args": {"path": "nowhere"}},
]

# One level only. Deeper listings differ on purpose: the port goes level by level, so a limit keeps
# the shallow entries, and sorts by path, so a listing of several levels reads as a tree. The
# reference goes depth first and sorts by name alone. The port's own tests cover that.
LIST_DIR_CASES: list[dict[str, Any]] = [
    {"name": "the workspace root", "args": {}},
    {"name": "a directory with files", "args": {"path": "docs"}},
    {"name": "files and a subdirectory", "args": {"path": "app"}},
    {"name": "hidden entries included", "args": {"path": "docs", "include_hidden": True}},
    {"name": "dependency directories included", "args": {"path": "docs", "include_ignored": True}},
    {"name": "sorted by type", "args": {"path": "app", "sort": "type"}},
    {"name": "entry limit", "args": {"path": "docs", "max_entries": 2}},
    {"name": "relative to a default cwd", "cwd": "app", "args": {"path": "util"}},
    {"name": "path is a file", "args": {"path": "app/main.py"}},
    {"name": "path is missing", "args": {"path": "nowhere"}},
]

SEARCH_TEXT_CASES: list[dict[str, Any]] = [
    {"name": "literal, case-insensitive by default", "args": {"query": "hello"}},
    {"name": "literal, case-sensitive", "args": {"query": "Hello", "case_sensitive": True}},
    {"name": "regex", "args": {"query": r"def \w+\(", "regex": True}},
    {"name": "regex, case-sensitive", "args": {"query": "^HELLO", "regex": True, "case_sensitive": True}},
    {"name": "regex metacharacters are literal without regex", "args": {"query": "main()"}},
    {"name": "context lines", "args": {"query": "nothing", "path": "app/notes.md", "context_lines": 1}},
    {"name": "context at the edges of a file", "args": {"query": "Notes", "path": "app", "context_lines": 2}},
    {"name": "result limit", "args": {"query": "hello", "max_results": 2}},
    {"name": "include globs", "args": {"query": "hello", "include_globs": ["*.md"]}},
    {"name": "single glob argument", "args": {"query": "hello", "glob": "*.py"}},
    {"name": "exclude globs", "args": {"query": "hello", "exclude_globs": ["*.md"]}},
    {"name": "a single file", "args": {"query": "hello", "path": "app/util/text.py"}},
    {"name": "a subdirectory", "args": {"query": "hello", "path": "docs"}},
    {"name": "relative to a default cwd", "cwd": "app", "args": {"query": "hello", "path": "util"}},
    {"name": "small preview budget", "args": {"query": "Hello World", "max_preview_bytes": 80}},
    {"name": "no matches", "args": {"query": "definitely-not-present"}},
    {"name": "path is missing", "args": {"query": "hello", "path": "nowhere"}},
]


def run_tree_tool(tool_name: str, tool: Any, cases: list[dict[str, Any]]) -> dict[str, Any]:
    recorded: list[dict[str, Any]] = []
    with tempfile.TemporaryDirectory(prefix="wch-golden-") as temp:
        root = Path(temp).resolve()
        materialize(root, TREE_FILES)
        workspace = Workspace(root)
        for case in cases:
            cwd = root.joinpath(*case["cwd"].split("/")) if case.get("cwd") else root
            record = {"name": case["name"], "cwd": case.get("cwd", "."), "args": case["args"]}
            try:
                payload = tool(
                    dict(case["args"]),
                    resolve_existing=lambda p, cwd=cwd: workspace.resolve_existing_at(cwd, p),
                    workspace=workspace,
                    # Record the built-in engine, not fd/rg, whatever happens to be installed here.
                    cached_which=lambda *names: None,
                )
                payload.setdefault("ok", True)
                record["result"] = payload
                record["text"] = render_tool_text(tool_name, payload, is_error=False)
            except ToolFailure as exc:
                record["failure"] = {"code": exc.code, "message": exc.message, "category": exc.category}
            recorded.append(portable(record, root))
    return {"files": TREE_FILES, "cases": recorded}


# A repository built from fixed content, authors and dates, so its commit hashes are the same
# wherever it is rebuilt. `repo` is the repository; `plain` is a directory outside any repository.
GIT_IDENTITY = {
    "GIT_AUTHOR_NAME": "Test Author",
    "GIT_AUTHOR_EMAIL": "author@example.com",
    "GIT_COMMITTER_NAME": "Test Author",
    "GIT_COMMITTER_EMAIL": "author@example.com",
    # Ignore the machine's own git configuration (line-ending conversion, signing, default branch).
    "GIT_CONFIG_NOSYSTEM": "1",
}

GIT_STEPS: list[dict[str, Any]] = [
    {"write": "repo/README.md", "text": "# Demo\n"},
    {"write": "repo/src/app.py", "text": "print('one')\n"},
    {"write": "repo/src/util.py", "text": "def helper():\n    return 1\n"},
    {"write": "repo/docs/guide.md", "text": "Guide\n"},
    {"write": "plain/note.txt", "text": "not in a repository\n"},
    {"git": ["init", "--quiet", "--initial-branch=main", "repo"]},
    {"git": ["-C", "repo", "add", "."]},
    {"git": ["-C", "repo", "commit", "--quiet", "-m", "Initial commit"], "date": "2024-01-01T10:00:00+00:00"},
    {"write": "repo/src/app.py", "text": "print('one')\nprint('two')\n"},
    {"git": ["-C", "repo", "commit", "--quiet", "-am", "Add second line"], "date": "2024-01-02T10:00:00+00:00"},
    {"write": "repo/docs/guide.md", "text": "Guide\nMore\n"},
    {"git": ["-C", "repo", "commit", "--quiet", "-am", "Expand guide"], "date": "2024-01-03T10:00:00+00:00"},
    {"write": "repo/src/new file.py", "text": "x = 1\n"},
    {"git": ["-C", "repo", "add", "."]},
    {"git": ["-C", "repo", "commit", "--quiet", "-m", "Add file with a space"], "date": "2024-01-04T10:00:00+00:00"},
    # Uncommitted work: an unstaged edit, a staged edit, an untracked file, a deletion and a staged rename.
    {"write": "repo/README.md", "text": "# Demo\n\nUnstaged change\n"},
    {"write": "repo/src/app.py", "text": "print('one')\nprint('two')\nprint('three')\n"},
    {"git": ["-C", "repo", "add", "src/app.py"]},
    {"write": "repo/scratch.txt", "text": "tmp\n"},
    {"remove": "repo/src/util.py"},
    {"git": ["-C", "repo", "mv", "docs/guide.md", "docs/manual.md"]},
]

GIT_CASES: list[dict[str, Any]] = [
    {"tool": "git_status", "name": "working tree with every kind of change", "args": {}},
    {"tool": "git_status", "name": "without untracked files", "args": {"include_untracked": False}},
    {"tool": "git_status", "name": "entry limit", "args": {"max_entries": 2}},
    {"tool": "git_status", "name": "from a subdirectory", "args": {"path": "src"}},
    {"tool": "git_status", "name": "outside any repository", "cwd": ".", "args": {"path": "plain"}},
    {"tool": "git_diff", "name": "unstaged changes", "args": {}},
    {"tool": "git_diff", "name": "staged changes only", "args": {"staged": True, "unstaged": False}},
    {"tool": "git_diff", "name": "staged and unstaged", "args": {"staged": True}},
    {"tool": "git_diff", "name": "one path", "args": {"path": "README.md"}},
    {"tool": "git_diff", "name": "several paths", "args": {"paths": ["src/app.py", "README.md"], "staged": True}},
    {"tool": "git_diff", "name": "a deleted file", "args": {"path": "src/util.py"}},
    {"tool": "git_diff", "name": "a directory", "args": {"path": "src", "staged": True}},
    {"tool": "git_diff", "name": "no context lines", "args": {"path": "README.md", "context_lines": 0}},
    {"tool": "git_diff", "name": "byte limit", "args": {"max_bytes": 120}},
    {"tool": "git_diff", "name": "nothing changed at this path", "args": {"path": "src/new file.py"}},
    {"tool": "git_diff", "name": "from the workspace root", "cwd": ".", "args": {"path": "repo/README.md"}},
    {"tool": "git_diff", "name": "outside any repository", "cwd": ".", "args": {"path": "plain"}},
    {"tool": "git_log", "name": "whole history", "args": {}},
    {"tool": "git_log", "name": "first page", "args": {"max_count": 2}},
    {"tool": "git_log", "name": "second page", "args": {"max_count": 2, "skip": 2}},
    {"tool": "git_log", "name": "history of a directory", "args": {"path": "src"}},
    {"tool": "git_log", "name": "history of a file", "args": {"path": "README.md"}},
    {"tool": "git_log", "name": "from another revision", "args": {"ref": "HEAD~2"}},
    {"tool": "git_log", "name": "from the workspace root", "cwd": ".", "args": {"path": "repo/src"}},
    {"tool": "git_log", "name": "revision that looks like an option", "args": {"ref": "--all"}},
    {"tool": "git_log", "name": "unknown revision", "args": {"ref": "no-such-branch"}},
    {"tool": "git_log", "name": "outside any repository", "cwd": ".", "args": {"path": "plain"}},
]


def build_git_fixture(root: Path) -> None:
    empty_config = root / "empty.gitconfig"
    empty_config.write_text("", encoding="utf-8")
    os.environ.update(GIT_IDENTITY)
    os.environ["GIT_CONFIG_GLOBAL"] = str(empty_config)
    for step in GIT_STEPS:
        if "write" in step:
            target = root.joinpath(*step["write"].split("/"))
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(step["text"].encode("utf-8"))
        elif "remove" in step:
            root.joinpath(*step["remove"].split("/")).unlink()
        else:
            env = dict(os.environ)
            if "date" in step:
                env["GIT_AUTHOR_DATE"] = env["GIT_COMMITTER_DATE"] = step["date"]
            subprocess.run(["git", *step["git"]], cwd=root, env=env, check=True, capture_output=True)


def run_git() -> dict[str, Any]:
    recorded: list[dict[str, Any]] = []
    with tempfile.TemporaryDirectory(prefix="wch-golden-") as temp:
        root = Path(temp).resolve()
        build_git_fixture(root)
        workspace = Workspace(root)
        for case in GIT_CASES:
            cwd_text = case.get("cwd", "repo")
            cwd = root if cwd_text == "." else root.joinpath(*cwd_text.split("/"))
            tools = GitTools(
                workspace=workspace,
                default_cwd=lambda cwd=cwd: cwd,
                resolve_existing=lambda p, cwd=cwd: workspace.resolve_existing_at(cwd, p),
                resolve_for_write=lambda p, cwd=cwd: workspace.resolve_for_write_at(cwd, p),
                git_path_filter=lambda raw, cwd=cwd: (
                    normalize_rel_display(cwd, workspace.root)
                    if raw == "."
                    else workspace.resolve_for_write_at(cwd, raw).display
                ),
                command_env=lambda extra: dict(os.environ),
                require_git=lambda: shutil.which("git"),
                patch_baselines={},
            )
            method = {"git_status": tools.status, "git_diff": tools.diff, "git_log": tools.log}[case["tool"]]
            record = {"tool": case["tool"], "name": case["name"], "cwd": cwd_text, "args": case["args"]}
            try:
                payload = method(dict(case["args"]))
                payload.setdefault("ok", True)
                record["result"] = payload
                record["text"] = render_tool_text(case["tool"], payload, is_error=False)
            except ToolFailure as exc:
                record["failure"] = {"code": exc.code, "message": exc.message, "category": exc.category}
            recorded.append(portable(record, root))
    return {"identity": GIT_IDENTITY, "steps": GIT_STEPS, "cases": recorded}


def patch(*lines: str) -> str:
    return "\n".join(("*** Begin Patch", *lines, "*** End Patch")) + "\n"


APP_PY = (
    "import os\n\n\ndef main():\n    print('one')\n    print('two')\n\n\n"
    "def other():\n    print('one')\n    print('two')\n"
)

PATCH_FILES: list[dict[str, Any]] = [
    {"path": "notes.txt", "text": "alpha\nbeta\ngamma\ndelta\n"},
    {"path": "src/app.py", "text": APP_PY},
    {"path": "win.txt", "text": "one\r\ntwo\r\nthree\r\n"},
    {"path": "bom.txt", "base64": b64(b"\xef\xbb\xbffirst\nsecond\n")},
    {"path": "no-newline.txt", "text": "last line without newline"},
    {"path": "empty.txt", "text": ""},
    {"path": "mixed.txt", "text": "a\r\nb\nc\rd\n"},
    {"path": "latin1.txt", "base64": b64(b"caf\xe9\n")},
    {"path": "dir/keep.txt", "text": "keep\n"},
]

PATCH_CASES: list[dict[str, Any]] = [
    {"name": "update one line", "patch": patch("*** Update File: notes.txt", " alpha", "-beta", "+BETA", " gamma")},
    {"name": "bare hunk marker", "patch": patch("*** Update File: notes.txt", "@@", "-gamma", "+GAMMA")},
    {"name": "hunk marker with a label", "patch": patch("*** Update File: src/app.py", "@@ def other():", " def other():", "-    print('one')", "+    print('1')")},
    {"name": "add a file in new directories", "patch": patch("*** Add File: new/deep/file.txt", "+hello", "+world")},
    {"name": "add a file with no lines", "patch": patch("*** Add File: blank.txt")},
    {"name": "delete a file", "patch": patch("*** Delete File: notes.txt")},
    {"name": "move and edit", "patch": patch("*** Update File: notes.txt", "*** Move to: renamed/notes.md", "-alpha", "+ALPHA")},
    {"name": "move without editing", "patch": patch("*** Update File: notes.txt", "*** Move to: moved.txt")},
    {"name": "two hunks in one file", "patch": patch(
        "*** Update File: src/app.py",
        "@@",
        " def main():",
        "-    print('one')",
        "+    print('first')",
        "@@",
        " def other():",
        "     print('one')",
        "-    print('two')",
        "+    print('second')",
    )},
    {"name": "several files", "patch": patch(
        "*** Update File: notes.txt", "-delta", "+DELTA",
        "*** Add File: extra.txt", "+extra",
        "*** Delete File: dir/keep.txt",
    )},
    {"name": "blank lines between sections", "patch": patch(
        "*** Update File: notes.txt", "-delta", "+DELTA",
        "",
        "*** Add File: extra.txt", "+extra",
    )},
    {"name": "crlf line endings are kept", "patch": patch("*** Update File: win.txt", " one", "-two", "+TWO", " three")},
    {"name": "byte order mark is kept", "patch": patch("*** Update File: bom.txt", "-first", "+FIRST")},
    {"name": "missing final newline is kept", "patch": patch("*** Update File: no-newline.txt", "-last line without newline", "+changed")},
    {"name": "first line of an empty file", "patch": patch("*** Update File: empty.txt", "+added")},
    {"name": "insertion without context goes to the top", "patch": patch("*** Update File: notes.txt", "+top")},
    {"name": "removing every line", "patch": patch("*** Update File: notes.txt", "-alpha", "-beta", "-gamma", "-delta")},
    {"name": "mixed line endings become the first kind", "patch": patch("*** Update File: mixed.txt", "-b", "+B")},
    {"name": "context not found", "patch": patch("*** Update File: notes.txt", " alpha", "-nope", "+x")},
    {"name": "ambiguous context", "patch": patch("*** Update File: src/app.py", "-    print('one')", "+    print('ONE')")},
    {"name": "ambiguous context settled by a line hint", "patch": patch("*** Update File: src/app.py", "@@ -10,1 +10,1 @@", "-    print('one')", "+    print('ONE')")},
    {"name": "line hint near the first occurrence", "patch": patch("*** Update File: src/app.py", "@@ -4,2 +4,2 @@ def main():", "-    print('one')", "+    print('ONE')")},
    {"name": "overlapping hunks", "patch": patch("*** Update File: notes.txt", "@@", " alpha", "-beta", "+B", "@@", "-beta", "-gamma", "+G")},
    {"name": "add over an existing file", "patch": patch("*** Add File: notes.txt", "+x")},
    {"name": "delete a directory", "patch": patch("*** Delete File: dir")},
    {"name": "update a directory", "patch": patch("*** Update File: dir", "-x", "+y")},
    {"name": "update a missing file", "patch": patch("*** Update File: missing.txt", "-x", "+y")},
    {"name": "delete a missing file", "patch": patch("*** Delete File: missing.txt")},
    {"name": "dry run", "dry_run": True, "patch": patch("*** Update File: notes.txt", "-beta", "+BETA", "*** Add File: extra.txt", "+extra")},
    {"name": "no envelope", "patch": "just some text\n"},
    {"name": "unknown section", "patch": patch("*** Frobnicate: notes.txt")},
    {"name": "add line without a plus", "patch": patch("*** Add File: a.txt", "hello")},
    {"name": "update line without a marker", "patch": patch("*** Update File: notes.txt", "alpha")},
    {"name": "update then delete the same file", "patch": patch("*** Update File: notes.txt", "-beta", "+BETA", "*** Delete File: notes.txt")},
    {"name": "delete then update the same file", "patch": patch("*** Delete File: notes.txt", "*** Update File: notes.txt", "-beta", "+BETA")},
    {"name": "two sections for the same file", "patch": patch(
        "*** Update File: notes.txt", "-beta", "+BETA",
        "*** Update File: notes.txt", "-BETA", "+beta again",
    )},
    {"name": "path climbs out", "patch": patch("*** Update File: ../outside.txt", "-x", "+y")},
    {"name": "absolute path outside", "patch": patch("*** Add File: /etc/webcoding-test.txt", "+x")},
    {"name": "absolute path inside", "patch": patch("*** Update File: {ROOT}/notes.txt", "-beta", "+BETA")},
    {"name": "empty patch", "patch": patch()},
    {"name": "target is not utf-8", "patch": patch("*** Update File: latin1.txt", "-x", "+y")},
    {"name": "relative to a default cwd", "cwd": "src", "patch": patch("*** Update File: app.py", " def main():", "-    print('one')", "+    print('uno')")},
    {"name": "move over an existing file", "patch": patch("*** Update File: notes.txt", "*** Move to: win.txt", "-beta", "+BETA")},
    {"name": "a failing section leaves every file untouched", "patch": patch(
        "*** Update File: notes.txt", "-beta", "+BETA",
        "*** Add File: extra.txt", "+extra",
        "*** Update File: win.txt", "-not there", "+x",
    )},
    {"name": "spaces around the path", "patch": patch("*** Update File:   notes.txt  ", "-beta", "+BETA")},
]


def tree_bytes(root: Path) -> dict[str, str]:
    return {
        item.relative_to(root).as_posix(): b64(item.read_bytes())
        for item in sorted(root.rglob("*"))
        if item.is_file()
    }


def run_apply_patch() -> dict[str, Any]:
    import threading

    from coding_tools_mcp.patching import AtomicPatchCommitter
    from coding_tools_mcp.tools.patch_tools import apply_patch_tool

    recorded: list[dict[str, Any]] = []
    for case in PATCH_CASES:
        with tempfile.TemporaryDirectory(prefix="wch-golden-") as temp:
            root = Path(temp).resolve()
            materialize(root, PATCH_FILES)
            workspace = Workspace(root)
            cwd = root.joinpath(*case["cwd"].split("/")) if case.get("cwd") else root
            args = {"patch": case["patch"].replace(ROOT_TOKEN, str(root)), "dry_run": case.get("dry_run", False)}
            record = {"name": case["name"], "cwd": case.get("cwd", "."), "args": {"patch": case["patch"], "dry_run": args["dry_run"]}}
            try:
                payload = apply_patch_tool(
                    args,
                    workspace=workspace,
                    resolve_existing=lambda p, cwd=cwd: workspace.resolve_existing_at(cwd, p),
                    resolve_for_write=lambda p, cwd=cwd: workspace.resolve_for_write_at(cwd, p),
                    default_cwd_display=lambda cwd=cwd: normalize_rel_display(cwd, workspace.root),
                    patch_lock=threading.Lock(),
                    patch_committer=AtomicPatchCommitter(),
                    patch_baselines={},
                )
                payload.setdefault("ok", True)
                record["result"] = payload
                record["text"] = render_tool_text("apply_patch", payload, is_error=False)
            except ToolFailure as exc:
                record["failure"] = {
                    "code": exc.code,
                    "message": exc.message,
                    "category": exc.category,
                    "retryable": exc.retryable,
                    "details": exc.details,
                }
            record["after"] = tree_bytes(root)
            recorded.append(portable(record, root))
    return {"files": PATCH_FILES, "cases": recorded}


# Command results are checked without starting a process: a session is filled with output by hand,
# then asked for a result the way exec_command, write_stdin and read_output would ask.
LINES_30 = "".join(f"line {number}\n" for number in range(1, 31))

EXEC_CASES: list[dict[str, Any]] = [
    {"name": "short output, exit 0", "steps": [{"stdout": "hello\nworld\n", "exit": 0}, {"call": {}}]},
    {"name": "stderr only, exit 2", "steps": [{"stderr": "bad thing\n", "exit": 2}, {"call": {}}]},
    {"name": "both streams", "steps": [{"stdout": "out\n", "stderr": "err\n", "exit": 1}, {"call": {}}]},
    {"name": "no output at all", "steps": [{"exit": 0}, {"call": {}}]},
    {"name": "still running", "steps": [{"stdout": "started\n"}, {"call": {}}]},
    {"name": "no trailing newline", "steps": [{"stdout": "partial line", "exit": 0}, {"call": {}}]},
    {"name": "crlf output", "steps": [{"stdout": "a\r\nb\r\n", "exit": 0}, {"call": {}}]},
    {"name": "more than twenty lines", "steps": [{"stdout": LINES_30, "exit": 0}, {"call": {}}]},
    {"name": "more than twenty lines, still running", "steps": [{"stdout": LINES_30}, {"call": {}}]},
    {"name": "both streams cut", "steps": [{"stdout": LINES_30, "stderr": LINES_30, "exit": 0}, {"call": {}}]},
    {"name": "only stderr cut", "steps": [{"stdout": "ok\n", "stderr": LINES_30, "exit": 1}, {"call": {}}]},
    {"name": "tail_lines five", "steps": [{"stdout": LINES_30, "exit": 0}, {"call": {"tail_lines": 5}}]},
    {"name": "tail_lines large enough", "steps": [{"stdout": LINES_30, "exit": 0}, {"call": {"tail_lines": 100}}]},
    {"name": "byte limit between lines", "steps": [{"stdout": LINES_30, "exit": 0}, {"call": {"tail_lines": 100, "max_output_bytes": 40}}]},
    {"name": "byte limit inside the last line", "steps": [{"stdout": "x" * 100 + "\n", "exit": 0}, {"call": {"max_output_bytes": 10}}]},
    {"name": "byte limit inside a multibyte line", "steps": [{"stdout": "繁體中文繁體中文\n", "exit": 0}, {"call": {"max_output_bytes": 10}}]},
    {"name": "output_mode none", "steps": [{"stdout": "hello\n", "exit": 0}, {"call": {"output_mode": "none"}}]},
    {"name": "output_mode summary", "steps": [{"stdout": "one\ntwo\n", "stderr": "warn\n", "exit": 0}, {"call": {"output_mode": "summary"}}]},
    {"name": "output_mode full", "steps": [{"stdout": LINES_30, "exit": 0}, {"call": {"output_mode": "full", "tail_lines": 1000}}]},
    {"name": "output_mode tail", "steps": [{"stdout": LINES_30, "exit": 0}, {"call": {"output_mode": "tail", "tail_lines": 3}}]},
    {"name": "verbosity summary", "steps": [{"stdout": "building\ndone in 3s\n", "exit": 0}, {"call": {"verbosity": "summary"}}]},
    {"name": "verbosity summary, running", "steps": [{"stdout": "building\n"}, {"call": {"verbosity": "summary"}}]},
    {"name": "verbosity summary, quoted tail", "steps": [{"stdout": "it's done\n", "exit": 0}, {"call": {"verbosity": "summary"}}]},
    {"name": "verbosity summary, long tail", "steps": [{"stdout": "y" * 200 + "\n", "exit": 0}, {"call": {"verbosity": "summary"}}]},
    {"name": "verbosity preview", "steps": [{"stdout": "one\ntwo\n", "stderr": "warn\n", "exit": 0}, {"call": {"verbosity": "preview"}}]},
    {"name": "verbosity preview, cut", "steps": [{"stdout": LINES_30, "exit": 0}, {"call": {"verbosity": "preview", "tail_lines": 1000, "preview_bytes": 80}}]},
    {"name": "verbosity preview, tiny", "steps": [{"stdout": LINES_30, "exit": 0}, {"call": {"verbosity": "preview", "tail_lines": 1000, "preview_bytes": 20}}]},
    {"name": "verbosity full", "steps": [{"stdout": "one\n", "exit": 0}, {"call": {"verbosity": "full"}}]},
    {"name": "timed out", "steps": [{"stdout": "working\n", "exit": 1, "timed_out": True}, {"call": {}}]},
    {"name": "stopped by a signal", "steps": [{"stdout": "working\n", "exit": 1, "signal": "SIGTERM"}, {"call": {}}]},
    {
        "name": "each call returns only what is new",
        "steps": [
            {"stdout": "first\n"},
            {"call": {}},
            {"call": {}},
            {"stdout": "second\n", "stderr": "oops\n"},
            {"call": {}},
            {"stdout": "third\n", "exit": 0},
            {"call": {}},
            {"call": {"output_mode": "full"}},
        ],
    },
    {
        "name": "an explicit cursor does not move the remembered one",
        "steps": [
            {"stdout": "first\nsecond\n"},
            {"call": {"after_cursor": {"stdout": 6, "stderr": 0}}},
            {"call": {"after_cursor": {"stdout": 6, "stderr": 0}}},
            {"call": {}},
            {"call": {"after_cursor": {"stdout": 999, "stderr": 0}}},
        ],
    },
    {
        "name": "output older than the buffer is dropped",
        "buffer_limit": 40,
        "steps": [
            {"stdout": LINES_30, "exit": 0},
            {"call": {}},
            {"call": {"after_cursor": {"stdout": 0, "stderr": 0}}},
            {"read": {"output_ref": "session:S1:stdout"}},
            {"read": {"output_ref": "session:S1:stdout", "offset": 250, "limit": 10}},
        ],
    },
    {
        "name": "reading retained output page by page",
        "steps": [
            {"stdout": "0123456789abcdefghij", "stderr": "E", "exit": 0},
            {"read": {"output_ref": "session:S1:stdout", "limit": 8}},
            {"read": {"output_ref": "session:S1:stdout", "offset": 8, "limit": 8}},
            {"read": {"output_ref": "session:S1:stdout", "offset": 16, "limit": 8}},
            {"read": {"output_ref": "session:S1:stdout", "offset": 99}},
            {"read": {"output_ref": "session:S1:stderr"}},
            {"read": {"output_ref": "session:S1:full"}},
            {"read": {"output_ref": "session:S1:full", "stream": "stderr"}},
            {"read": {"output_ref": "session:S1:stdout", "stream": "stderr"}},
            {"read": {"output_ref": "S1"}},
            {"read": {"output_ref": "session:nope:stdout"}},
        ],
    },
]


def run_exec_format() -> dict[str, Any]:
    from coding_tools_mcp.processes import ExecSession
    from coding_tools_mcp.session_store import ExecutionRegistry

    class FakeProcess:
        pid = 4242
        stdin = None

        def __init__(self) -> None:
            self.code: int | None = None

        def poll(self) -> int | None:
            return self.code

    recorded: list[dict[str, Any]] = []
    for case in EXEC_CASES:
        process = FakeProcess()
        session = ExecSession(session_id="S1", process=process)
        if case.get("buffer_limit"):
            session.buffer_limit = case["buffer_limit"]
        registry = ExecutionRegistry()
        registry.sessions["S1"] = session
        answers: list[dict[str, Any]] = []
        for step in case["steps"]:
            if "call" in step:
                args = dict(step["call"])
                payload = registry._snapshot_session(session, args, int(args.get("max_output_bytes", 65536)))
                payload["elapsed_ms"] = 1234
                result = registry._format_session_output(session, payload, args)
                answers.append({"result": result, "text": render_tool_text("exec_command", result, is_error=False)})
            elif "read" in step:
                try:
                    result = registry.read_output(dict(step["read"]))
                    answers.append({"result": result, "text": render_tool_text("read_output", result, is_error=False)})
                except ToolFailure as exc:
                    answers.append({"failure": {"code": exc.code, "message": exc.message, "category": exc.category}})
            else:
                if step.get("stdout"):
                    session.append_stdout(step["stdout"].encode("utf-8"))
                if step.get("stderr"):
                    session.append_stderr(step["stderr"].encode("utf-8"))
                if "exit" in step:
                    process.code = step["exit"]
                    session.timed_out = bool(step.get("timed_out", False))
                    session.refresh_status()
                    session.signal_name = step.get("signal")
        recorded.append({"name": case["name"], "buffer_limit": case.get("buffer_limit"), "steps": case["steps"], "answers": answers})
    return {"cases": recorded}


POLICY_COMMANDS: list[str] = [
    # Everyday work.
    "ls -la",
    "git status",
    "git add . && git commit -m 'wip'",
    "git push",
    "git push origin main",
    "git push -u origin feature",
    "git branch -d merged-branch",
    "git branch --list",
    "git checkout main",
    "git checkout -b new-branch",
    "git restore --staged file.txt",
    "git stash",
    "git stash pop",
    "git reset HEAD~1",
    "git reset --soft HEAD~1",
    "git clean -n",
    "git log --oneline -5",
    "npm install",
    "npm run build",
    "python script.py",
    "rm file.txt",
    "rm -f file.txt",
    "del file.txt",
    "Remove-Item file.txt",
    "Remove-Item -Force file.txt",
    "rmdir empty-dir",
    "mkdir -p a/b/c",
    "echo rm -rf / is dangerous",
    "grep -r pattern src",
    "cp -r src dst",
    "find . -name '*.log'",
    "format-table",
    "Get-ChildItem -Recurse",
    "reg query HKCU\\Software",
    "echo format c: later",
    # Deleting trees.
    "rm -rf build",
    "rm -r build",
    "rm -fr build",
    "rm -Rf build",
    "rm --recursive build",
    "sudo rm -rf /var/tmp/x",
    "cd build && rm -rf *",
    "true; rm -rf node_modules",
    "(rm -rf dist)",
    "find . -name '*.tmp' -delete",
    "Remove-Item -Recurse -Force build",
    "Remove-Item build -Recurse",
    "remove-item build -r",
    "ri build -rec",
    "rm build -Recurse",
    "del /s /q build",
    "erase /s build",
    "rd /s /q build",
    "rmdir /s build",
    "rmdir build -Recurse",
    # Disks and the registry.
    "mkfs.ext4 /dev/sdb1",
    "mkfs /dev/sdb1",
    "format d:",
    "format.com d: /q",
    "Clear-Disk -Number 1",
    "Remove-Partition -DriveLetter D",
    "diskpart /s script.txt",
    "reg delete HKCU\\Software\\X /f",
    "reg.exe delete HKLM\\Software\\X",
    # Git history and work that cannot be recovered.
    "git push --force",
    "git push -f origin main",
    "git push --force-with-lease",
    "git push --force-with-lease=main origin main",
    "git push origin --delete old-branch",
    "git push origin :old-branch",
    "git push origin +main",
    "git push -d origin old-branch",
    "git branch -D feature",
    "git -C repo branch -D feature",
    "GIT BRANCH -D feature",
    "git stash drop",
    "git stash clear",
    "git checkout -f",
    "git checkout --force main",
    "git checkout -- .",
    "git restore --force file",
    "git reset --hard",
    "git reset --hard HEAD~3",
    "git clean -fd",
    "git clean -xdf",
    "git filter-branch --tree-filter 'rm secrets' HEAD",
    "git filter-repo --path secrets --invert-paths",
    "git status && git reset --hard origin/main",
    "echo done\ngit clean -f",
    # Spellings that only look alike.
    "git pushy --force",
    "mygit push --force",
    "git commit -m 'reset --hard explained'",
    "git log --grep='push --force'",
    "rmx -rf build",
    "echo 'git branch -d x'",
    "git branch -d feature",
]


def run_policy() -> dict[str, Any]:
    from coding_tools_mcp.command_policy import is_irreversible_command

    return {"commands": [{"cmd": cmd, "irreversible": is_irreversible_command(cmd)} for cmd in POLICY_COMMANDS]}


# list_dir is registered in the reference but left out of its public catalog, which was capped at 20.
def write(name: str, data: Any) -> None:
    path = HERE / name
    path.write_text(json.dumps(data, ensure_ascii=False, indent=1) + "\n", encoding="utf-8", newline="\n")
    print(f"{name}: {path.stat().st_size} bytes")


write("read-file.json", run_read_file())
write("list-files.json", run_tree_tool("list_files", list_files_tool, LIST_FILES_CASES))
write(
    "list-dir.json",
    run_tree_tool(
        "list_dir",
        lambda args, resolve_existing, workspace, cached_which: list_dir_tool(
            args, resolve_existing=resolve_existing, workspace=workspace
        ),
        LIST_DIR_CASES,
    ),
)
write("search-text.json", run_tree_tool("search_text", search_text_tool, SEARCH_TEXT_CASES))
write("git.json", run_git())
write("apply-patch.json", run_apply_patch())
write("exec-format.json", run_exec_format())
write("policy.json", run_policy())
