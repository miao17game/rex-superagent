#!/usr/bin/env python3
"""Rex Superagent Controller.

Manage, inspect, spawn, and dispatch tasks to CLI subagents
(claude-code, codex, opencode, pi, and optionally deepseek-harness / antigravity)
running inside Rex terminal sessions.
"""

from __future__ import annotations

import argparse
import contextlib
import copy
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from typing import Any


CONFIG_ENV_VAR = "REX_SUPERAGENT_CONFIG"
DEFAULT_CONFIG_PATH = "~/.rex-superagent/agents.json"
DEFAULT_TEMPLATE_PATH = Path(__file__).resolve().parent.parent / "config" / "agents.default.json"
with DEFAULT_TEMPLATE_PATH.open(encoding="utf-8") as template_file:
    DEFAULT_AGENT_CONFIG = json.load(template_file)
DEFAULT_AGENT_SPECS: dict[str, dict[str, Any]] = DEFAULT_AGENT_CONFIG["agents"]


def agent_config_path(path: str | None = None) -> str:
    return os.path.abspath(os.path.expanduser(path or os.environ.get(CONFIG_ENV_VAR) or DEFAULT_CONFIG_PATH))


def validate_agent_specs(specs: dict[str, dict[str, Any]]) -> None:
    for agent, spec in specs.items():
        if not isinstance(agent, str) or not agent.strip() or not isinstance(spec, dict):
            raise ValueError("agents must map non-empty agent names to objects")
        if not isinstance(spec.get("enabled"), bool):
            raise ValueError(f"agents.{agent}.enabled must be a boolean")
        for field in ("prefix", "model_flag", "role", "avoid"):
            value = spec.get(field)
            if not isinstance(value, str) or (field in ("prefix", "model_flag") and not value.strip()):
                raise ValueError(f"agents.{agent}.{field} must be a string (non-empty for prefix/model_flag)")
        for field in ("cli", "yolo_cli"):
            if field == "yolo_cli" and spec.get(field) is None:
                continue
            value = spec.get(field)
            if not isinstance(value, list) or not value or any(not isinstance(part, str) or not part for part in value):
                raise ValueError(f"agents.{agent}.{field} must be a non-empty list of non-empty strings")
        model = spec.get("default_model")
        if model is not None and (not isinstance(model, str) or not model.strip()):
            raise ValueError(f"agents.{agent}.default_model must be null or a non-empty string")


def load_agent_specs() -> dict[str, dict[str, Any]]:
    specs = copy.deepcopy(DEFAULT_AGENT_SPECS)
    config_path = agent_config_path()
    try:
        with open(config_path, encoding="utf-8") as config_file:
            config = json.load(config_file)
        if not isinstance(config, dict) or not isinstance(config.get("agents"), dict):
            raise ValueError("config must be an object with an 'agents' object")
        version = config.get("version", 1)
        if type(version) is not int or version != 1:
            raise ValueError("config.version must be 1")
        for agent, overrides in config["agents"].items():
            if not isinstance(overrides, dict):
                raise ValueError(f"agents.{agent} must be an object")
            specs[agent] = {**specs.get(agent, {}), **overrides}
        validate_agent_specs(specs)
        return specs
    except FileNotFoundError:
        return specs
    except (OSError, UnicodeError, ValueError, TypeError) as exc:
        print(f"Warning: cannot load agent config {config_path}: {exc}; falling back to defaults. User file is unchanged.", file=sys.stderr)
        return copy.deepcopy(DEFAULT_AGENT_SPECS)


def cmd_agents(args: argparse.Namespace) -> int:
    specs = load_agent_specs()
    config_path = agent_config_path()
    result = {
        "version": 1,
        "config_path": config_path,
        "config_exists": os.path.lexists(config_path),
        "agents": specs,
    }
    if args.json:
        print(json.dumps(result, ensure_ascii=False, indent=2))
    else:
        print(f"Config: {config_path} (exists={result['config_exists']})")
        for agent, spec in specs.items():
            print(f"\n{agent}: enabled={spec['enabled']}, prefix={spec['prefix']}, default_model={spec['default_model']}")
            print(f"  role: {spec['role']}\n  avoid: {spec['avoid']}")
            print(f"  spec: {json.dumps(spec, ensure_ascii=False)}")
    return 0


def cmd_init_config(args: argparse.Namespace) -> int:
    config_path = agent_config_path(args.path)
    status = "skipped"
    if args.force or not os.path.lexists(config_path):
        os.makedirs(os.path.dirname(config_path), exist_ok=True)
        try:
            with open(config_path, "w" if args.force else "x", encoding="utf-8") as config_file:
                json.dump(DEFAULT_AGENT_CONFIG, config_file, ensure_ascii=False, indent=2)
                config_file.write("\n")
            status = "created"
        except FileExistsError:
            pass
    result = {"status": status, "path": config_path}
    print(json.dumps(result, ensure_ascii=False, indent=2) if args.json else f"{status}: {config_path}")
    return 0

AGENT_ALIASES: dict[str, str] = {
    "claude": "claude-code",
    "claude-code": "claude-code",
    "claudecode": "claude-code",
    "codex": "codex",
    "opencode": "opencode",
    "pi": "pi",
    "dsh": "deepseek-harness",
    "deepseek": "deepseek-harness",
    "deepseek-harness": "deepseek-harness",
    "deepseek_harness": "deepseek-harness",
    "antigravity": "antigravity",
    "agy": "antigravity",
}

ANSI_RE = re.compile(r"\x1b\[[0-9;?]*[a-zA-Z]|\x1b\][^\x07]*\x07")
SPINNER_CHARS = set("⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏")
_REX_BIN_CACHE: str | None = None


def _is_executable_file(path: str) -> bool:
    return bool(path) and os.path.isfile(path) and os.access(path, os.X_OK)


def _version_sort_key(name: str) -> tuple[tuple[int, int | str], ...]:
    parts = re.split(r"(\d+)", name)
    return tuple((1, int(p)) if p.isdigit() else (0, p) for p in parts if p)


def _rex_fallback_candidates() -> list[str]:
    # Never include /Applications/Rex.app/Contents/MacOS/Rex: it is the GUI app,
    # and on case-insensitive APFS matching ".../rex" launches the GUI instead of the CLI.
    home = os.path.expanduser("~")
    candidates: list[str] = []
    if sys.platform == "darwin":
        versions_root = os.path.join(
            home,
            "Library",
            "Application Support",
            "com.superlogical.rex",
            "RexServer",
            "Versions",
        )
        rel_cli = os.path.join("Rex Server.app", "Contents", "MacOS", "rex")
        candidates.append(os.path.join(versions_root, "Current", rel_cli))

        if os.path.isdir(versions_root):
            try:
                entries = [e for e in os.listdir(versions_root) if e != "Current"]
            except OSError:
                entries = []
            for entry in sorted(entries, key=_version_sort_key, reverse=True):
                candidates.append(os.path.join(versions_root, entry, rel_cli))

        candidates.extend(
            [
                os.path.join(home, ".local", "bin", "rex"),
                "/opt/homebrew/bin/rex",
                "/usr/local/bin/rex",
            ]
        )
    else:
        candidates.extend(
            [
                os.path.join(home, ".local", "bin", "rex"),
                "/usr/local/bin/rex",
                "/usr/bin/rex",
                "/bin/rex",
            ]
        )
    return candidates


def resolve_rex_bin() -> str:
    """Locate the rex CLI binary even when invoked outside a Rex terminal PATH."""
    global _REX_BIN_CACHE
    env_bin = os.environ.get("REX_BIN")
    if env_bin:
        expanded = os.path.expanduser(env_bin)
        if _is_executable_file(expanded):
            return expanded
        raise RuntimeError(f"REX_BIN points to a non-executable path: {env_bin}")

    if _REX_BIN_CACHE and _is_executable_file(_REX_BIN_CACHE):
        return _REX_BIN_CACHE

    in_path = shutil.which("rex")
    if in_path and _is_executable_file(in_path):
        _REX_BIN_CACHE = in_path
        return in_path

    candidates = _rex_fallback_candidates()
    for candidate in candidates:
        if _is_executable_file(candidate):
            _REX_BIN_CACHE = candidate
            return candidate

    checked = ", ".join(candidates)
    raise RuntimeError(
        "Unable to locate the `rex` CLI in PATH or standard RexServer locations "
        f"(checked: {checked}). Set REX_BIN=/path/to/rex or symlink it into ~/.local/bin/rex."
    )


def run_rex(
    args: list[str],
    *,
    stdin_text: str | None = None,
    check: bool = True,
    unset_rex_block: bool = False,
) -> subprocess.CompletedProcess[str]:
    """Run a rex CLI command and return the completed process."""
    rex_bin = resolve_rex_bin()
    env: dict[str, str] | None = None
    if unset_rex_block and "REX_BLOCK" in os.environ:
        env = dict(os.environ)
        env.pop("REX_BLOCK", None)
    proc = subprocess.run(
        [rex_bin, *args],
        input=stdin_text,
        text=True,
        capture_output=True,
        env=env,
    )
    if check and proc.returncode != 0:
        err = proc.stderr.strip() or proc.stdout.strip() or f"exit code {proc.returncode}"
        raise RuntimeError(f"rex {' '.join(args)} failed: {err}")
    return proc


def run_rex_json(args: list[str], *, unset_rex_block: bool = False) -> Any:
    """Run a rex CLI command expecting JSON stdout."""
    proc = run_rex(args, unset_rex_block=unset_rex_block)
    try:
        return json.loads(proc.stdout)
    except json.JSONDecodeError as exc:
        raise RuntimeError(f"Invalid JSON from `rex {' '.join(args)}`: {exc}") from exc


def normalize_agent(name: str) -> str:
    """Normalize an agent name or alias to its canonical key."""
    specs = load_agent_specs()
    key = AGENT_ALIASES.get(name.strip().lower(), name.strip().lower())
    if key not in specs:
        valid = ", ".join(sorted(specs.keys()))
        raise ValueError(f"Unsupported agent '{name}'. Supported: {valid}")
    return key


def strip_ansi(text: str) -> str:
    """Remove ANSI escape sequences from terminal output."""
    return ANSI_RE.sub("", text)


def detect_agent(proc_info: dict[str, Any]) -> str | None:
    """Identify which supported agent is running in a Rex block, if any."""
    fg = proc_info.get("foreground")
    if not isinstance(fg, dict):
        return None

    name = str(fg.get("name") or "").lower()
    argv0 = str(fg.get("argv0") or "").lower()
    invoked = str(fg.get("invoked_path") or "").lower()
    path = str(fg.get("path") or "").lower()
    tokens = [name, argv0, invoked, path]

    if (
        argv0 == "claude"
        or invoked.endswith("/claude")
        or path.endswith("/claude")
        or "/.local/share/claude/" in path
    ):
        return "claude-code"

    if any(t == "codex" or t.endswith("/codex") for t in tokens):
        return "codex"

    if any(
        t in ("opencode", "opencode.exe")
        or t.endswith("/opencode")
        or t.endswith("/opencode.exe")
        for t in tokens
    ):
        return "opencode"

    if argv0 == "pi" or invoked.endswith("/pi") or path.endswith("/pi"):
        return "pi"

    if (
        "deepseek harness" in name
        or "deepseek harness" in path
        or any(t == "dsh" or t.endswith("/dsh") for t in tokens)
    ):
        return "deepseek-harness"

    if any(
        t in ("antigravity", "agy")
        or t.endswith("/antigravity")
        or t.endswith("/agy")
        for t in tokens
    ):
        return "antigravity"

    return None


def detect_status(agent_type: str, proc_info: dict[str, Any], capture_text: str) -> str:
    """Infer agent execution state ('idle', 'busy', 'error', 'exited', 'unknown') from process & screen."""
    fg = proc_info.get("foreground")
    if not fg or proc_info.get("last_exit") is not None:
        return "exited"

    clean = strip_ansi(capture_text)
    lines = [ln.rstrip() for ln in clean.splitlines() if ln.strip()]
    tail = lines[-15:] if lines else []
    tail_blob = "\n".join(tail)
    lower_blob = tail_blob.lower()

    # Error / modal-blocked indicators take precedence over prompt markers
    error_markers = (
        "unable to complete action",
        "failed to attach to task",
        "thread/resume failed",
        "return to command center",
    )
    if any(marker in lower_blob for marker in error_markers):
        return "error"

    # Interactive permission / confirmation / trust-folder prompts
    approval_markers = (
        "do you want to",
        "do you trust",
        "trust this",
        "trust the contents",
        "allow once",
        "always allow",
        "yes, allow",
        "enter to confirm",
        "press enter to continue",
        "confirm?",
        "(y/n)",
        "[y/n]",
        "allow access",
        "permission",
    )
    has_menu_cursor = any(re.match(r"^[❯›>]\s*\d+\.", ln.lstrip()) for ln in tail)
    if any(marker in lower_blob for marker in approval_markers) and (
        has_menu_cursor
        or "(y/n)" in lower_blob
        or "[y/n]" in lower_blob
        or "confirm" in lower_blob
        or "press enter to continue" in lower_blob
    ):
        return "waiting_approval"

    # Explicit active/busy indicators take precedence
    busy_markers = (
        "esc to interrupt",
        "ctrl+c to interrupt",
        "working",
        "thinking...",
        "generating",
    )
    if any(ch in tail_blob for ch in SPINNER_CHARS):
        return "busy"
    if any(marker in lower_blob for marker in busy_markers):
        return "busy"

    # Agent-specific idle prompt detection
    if agent_type == "claude-code":
        if any(ln.lstrip().startswith("❯") for ln in tail):
            return "idle"
    elif agent_type == "codex":
        # Exclude numbered menu items like "› 1. Return to command center"
        for ln in tail:
            stripped = ln.lstrip()
            if stripped.startswith("›") and not re.match(r"^›\s*\d+\.", stripped):
                return "idle"
    elif agent_type == "pi":
        if any(ln.lstrip().startswith("❯") for ln in tail):
            return "idle"
    elif agent_type == "deepseek-harness":
        if any(re.match(r"^(?:│\s*)?❯", ln.lstrip()) for ln in tail):
            return "idle"
    elif agent_type == "opencode":
        if "ctrl+p commands" in lower_blob or "ask anything" in lower_blob:
            return "idle"
    elif agent_type == "antigravity":
        if any(ln.lstrip().startswith((">", "❯")) for ln in tail):
            return "idle"

    return "unknown"


def get_child_pids(pid: int | None) -> list[int]:
    """Return direct child PIDs of the given process ID using pgrep."""
    if not pid:
        return []
    proc = subprocess.run(
        ["pgrep", "-P", str(pid)],
        text=True,
        capture_output=True,
    )
    if proc.returncode != 0 or not proc.stdout.strip():
        return []
    pids: list[int] = []
    for line in proc.stdout.splitlines():
        line = line.strip()
        if line.isdigit():
            pids.append(int(line))
    return pids


def is_managed_name(agent_type: str | None, window_label: str | None, block_label: str | None) -> bool:
    """Check whether the pane/tab name follows '<Prefix> - <name>' for its agent type."""
    specs = load_agent_specs()
    if not agent_type or agent_type not in specs:
        return False
    prefix = specs[agent_type]["prefix"]
    pattern = re.compile(rf"^{re.escape(prefix)} - \S+")
    for candidate in (window_label, block_label):
        if candidate and candidate != "shell" and pattern.match(candidate.strip()):
            return True
    return False


def format_managed_label(agent_type: str, topic: str | None, label: str | None) -> str:
    """Build and validate a managed subagent label: '<Prefix> - <topic>'."""
    prefix = load_agent_specs()[agent_type]["prefix"]
    if label:
        expected = f"{prefix} - "
        if not label.startswith(expected) or len(label) <= len(expected):
            raise ValueError(
                f"Managed label for {agent_type} must match '{prefix} - <name>', got {label!r}"
            )
        return label
    clean_topic = (topic or "").strip() or time.strftime("Task-%H%M%S")
    return f"{prefix} - {clean_topic}"


def normalize_path(path: str | None) -> str | None:
    """Normalize a filesystem path to its canonical realpath."""
    if not path:
        return None
    return os.path.realpath(os.path.abspath(path))


REGISTRY_VERSION = 1
REGISTRY_ENV_VAR = "REX_SUPERAGENT_REGISTRY"
DEFAULT_REGISTRY_PATH = "~/.local/state/rex-superagent/registry.json"
THEME_ENV_VAR = "REX_SUPERAGENT_THEME_PATH"
DEFAULT_THEME_PATH = "~/.local/state/rex-superagent/host-theme.json"
TASK_SUMMARY_LIMIT = 240
_HEX_COLOR_RE = re.compile(r"^#[0-9a-fA-F]{6}$")
_PALETTE_ENTRY_RE = re.compile(r"^(\d{1,3})=#?([0-9a-fA-F]{6})$")


def resolve_theme_cache_path() -> str:
    """Resolve the cached host theme snapshot path."""
    raw = os.environ.get(THEME_ENV_VAR) or DEFAULT_THEME_PATH
    return os.path.abspath(os.path.expanduser(raw))


def _sanitize_theme_entry(raw: Any) -> dict[str, Any] | None:
    if not isinstance(raw, dict):
        return None
    theme: dict[str, Any] = {}
    scheme = raw.get("scheme")
    if scheme in ("light", "dark"):
        theme["scheme"] = scheme
    for key in ("foreground", "background", "cursor"):
        val = raw.get(key)
        if isinstance(val, str):
            val = val.strip()
            if _HEX_COLOR_RE.match(val):
                theme[key] = val.lower()
    raw_palette = raw.get("palette")
    if isinstance(raw_palette, list) and raw_palette:
        slots: dict[int, str] = {}
        for item in raw_palette:
            if not isinstance(item, str):
                return None
            match = _PALETTE_ENTRY_RE.match(item.strip())
            if not match:
                return None
            idx = int(match.group(1))
            if idx < 0 or idx > 255 or idx in slots:
                return None
            slots[idx] = f"#{match.group(2).lower()}"
        if slots:
            theme["palette"] = [f"{idx}={slots[idx]}" for idx in sorted(slots)]
    return theme or None


def resolve_spawn_theme(conv_id: str | None = None) -> dict[str, Any] | None:
    """Load the best matching host terminal theme snapshot for newly spawned blocks."""
    path = resolve_theme_cache_path()
    try:
        with open(path, "r", encoding="utf-8") as f:
            data = json.load(f)
    except (OSError, ValueError):
        return None
    if not isinstance(data, dict):
        return None

    resolved_conv = (
        (conv_id or "").strip()
        or (os.environ.get("REX_SUPERAGENT_CONVERSATION_ID") or "").strip()
        or (os.environ.get("ANTIGRAVITY_CONVERSATION_ID") or "").strip()
        or (os.environ.get("OPENCODE_SESSION_ID") or "").strip()
    )
    conversations = data.get("conversations")
    if resolved_conv and isinstance(conversations, dict):
        theme = _sanitize_theme_entry(conversations.get(resolved_conv))
        if theme:
            return theme

    hosts = data.get("hosts")
    if isinstance(hosts, dict):
        host_hint = ""
        if os.environ.get("ANTIGRAVITY_CONVERSATION_ID") or os.environ.get("ANTIGRAVITY_SIDECAR_WEB_PORT"):
            host_hint = "antigravity"
        elif os.environ.get("OPENCODE_SESSION_ID"):
            host_hint = "opencode"
        if host_hint:
            theme = _sanitize_theme_entry(hosts.get(host_hint))
            if theme:
                return theme

    return _sanitize_theme_entry(data.get("default"))


def apply_block_theme_safe(block_id: str, theme: dict[str, Any] | None, *, session_id: str | None = None) -> None:
    """Best-effort apply terminal theme to a newly created placed block before starting the CLI."""
    if not block_id or not theme:
        return
    args = ["block", "call"]
    if session_id:
        args.extend(["-s", session_id])
    args.extend(["-b", block_id, "set_theme", json.dumps(theme, ensure_ascii=False)])
    try:
        run_rex_json(args)
    except RuntimeError:
        pass


def resolve_registry_path() -> str:
    """Resolve the conversation registry path, creating its parent directory."""
    raw = os.environ.get(REGISTRY_ENV_VAR) or DEFAULT_REGISTRY_PATH
    path = os.path.abspath(os.path.expanduser(raw))
    parent = os.path.dirname(path)
    if parent:
        os.makedirs(parent, exist_ok=True)
    return path


def _empty_registry() -> dict[str, Any]:
    return {"version": REGISTRY_VERSION, "blocks": {}}


@contextlib.contextmanager
def _registry_lock() -> Any:
    """Best-effort exclusive lock so concurrent writers merge instead of clobbering."""
    try:
        import fcntl
    except ImportError:  # pragma: no cover - non-POSIX fallback
        yield
        return

    lock_path = f"{resolve_registry_path()}.lock"
    handle = None
    try:
        handle = open(lock_path, "a+", encoding="utf-8")
        fcntl.flock(handle.fileno(), fcntl.LOCK_EX)
    except OSError:
        if handle is not None:
            handle.close()
        handle = None
    try:
        yield
    finally:
        if handle is not None:
            with contextlib.suppress(OSError):
                fcntl.flock(handle.fileno(), fcntl.LOCK_UN)
            handle.close()


def _load_registry() -> dict[str, Any]:
    """Load the registry, falling back to an empty structure on any corruption."""
    try:
        with open(resolve_registry_path(), "r", encoding="utf-8") as f:
            data = json.load(f)
    except (OSError, ValueError):
        return _empty_registry()
    if not isinstance(data, dict):
        return _empty_registry()
    blocks = data.get("blocks")
    if not isinstance(blocks, dict):
        blocks = {}
    data["version"] = REGISTRY_VERSION
    data["blocks"] = blocks
    return data


def _save_registry(data: dict[str, Any]) -> str:
    """Atomically persist the registry via temp file + os.replace."""
    path = resolve_registry_path()
    directory = os.path.dirname(path) or "."
    fd, tmp_path = tempfile.mkstemp(prefix=".registry-", suffix=".tmp", dir=directory)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(data, f, ensure_ascii=False, indent=2)
            f.write("\n")
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp_path, path)
    except BaseException:
        with contextlib.suppress(OSError):
            os.unlink(tmp_path)
        raise
    return path


def summarize_task_text(task_text: str | None) -> str:
    """Collapse whitespace and truncate task text for the registry summary."""
    if not task_text:
        return ""
    return re.sub(r"\s+", " ", task_text).strip()[:TASK_SUMMARY_LIMIT]


def record_block_event(
    block_id: str,
    *,
    last_action: str,
    session_id: str | None = None,
    window_id: str | None = None,
    placement: str | None = None,
    label: str | None = None,
    topic: str | None = None,
    agent_type: str | None = None,
    cwd: str | None = None,
    model: str | None = None,
    conv_id: str | None = None,
    task_text: str | None = None,
    done_file: str | None = None,
    status_hint: str | None = None,
    closed: bool = False,
) -> dict[str, Any]:
    """Insert or update one block entry in the conversation registry.

    Identity fields are only overwritten when a value is supplied, so partial
    events (e.g. `approve` without cwd) never erase earlier spawn metadata.
    """
    if not block_id:
        raise ValueError("block_id is required")
    if last_action not in ("spawn", "send", "watch", "approve", "interrupt", "close"):
        raise ValueError(f"Unsupported last_action: {last_action}")

    with _registry_lock():
        registry = _load_registry()
        blocks = registry["blocks"]
        previous = blocks.get(block_id)
        record: dict[str, Any] = dict(previous) if isinstance(previous, dict) else {}

        now_ms = int(time.time() * 1000)
        env_conv = (
            os.environ.get("REX_SUPERAGENT_CONVERSATION_ID")
            or os.environ.get("ANTIGRAVITY_CONVERSATION_ID")
            or os.environ.get("OPENCODE_SESSION_ID")
            or ""
        ).strip()
        resolved_conv = (conv_id or "").strip() or env_conv or str(record.get("conversation_id") or "")
        resolved_done = done_file or record.get("done_file") or ""

        updates: dict[str, Any] = {
            "block_id": block_id,
            "session_id": session_id,
            "window_id": window_id,
            "placement": placement,
            "label": label,
            "topic": topic,
            "agent_type": agent_type,
            "cwd": cwd,
            "model": model,
            "conversation_id": resolved_conv,
            "done_file": resolved_done or None,
            "last_action": last_action,
            "created_at": record.get("created_at") or now_ms,
            "updated_at": now_ms,
            "closed": True if closed else bool(record.get("closed", False)),
        }
        for key, value in updates.items():
            if value is None:
                continue
            record[key] = value

        if task_text is not None:
            record["task_summary"] = summarize_task_text(task_text)
        else:
            record.setdefault("task_summary", "")
        if status_hint is not None:
            record["status_hint"] = status_hint

        record["done_detected"] = bool(
            resolved_done
            and os.path.isfile(resolved_done)
            and os.path.getsize(resolved_done) > 0
        )

        blocks[block_id] = record
        registry["version"] = REGISTRY_VERSION
        _save_registry(registry)
        return record


def record_block_event_safe(block_id: str, **kwargs: Any) -> None:
    """Never let registry bookkeeping break the primary command."""
    try:
        record_block_event(block_id, **kwargs)
    except Exception as exc:  # noqa: BLE001 - registry is best-effort only
        print(f"Warning: failed to update rex-superagent registry: {exc}", file=sys.stderr)


def get_current_rex_session_id() -> str | None:
    """Return the current Rex session ID if running inside a live Rex block."""
    if not os.environ.get("REX_BLOCK"):
        return None
    try:
        info = run_rex_json(["whoami", "--json"])
    except RuntimeError:
        return None
    sid = info.get("session_id")
    return str(sid) if sid else None


def is_ancestor_of(parent: str, child: str) -> bool:
    """Return True when `child` is strictly inside `parent`."""
    if parent == child:
        return False
    return child.startswith(parent.rstrip("/") + "/")


_GIT_ROOT_CACHE: dict[str, bool] = {}


def git_root_cache(path: str) -> bool:
    """Memoized check that `path` is the top level of a git work tree."""
    if path not in _GIT_ROOT_CACHE:
        proc = subprocess.run(
            ["git", "-C", path, "rev-parse", "--show-toplevel"],
            text=True,
            capture_output=True,
        )
        top = proc.stdout.strip()
        _GIT_ROOT_CACHE[path] = proc.returncode == 0 and normalize_path(top) == path
    return _GIT_ROOT_CACHE[path]


def find_session_by_cwd(target_cwd: str) -> dict[str, Any] | None:
    """Find an existing Rex session whose blocks match target_cwd.

    Exact realpath matches win over parent/child path relations. Within a tier,
    sessions named after the directory, with purer cwds and more matched blocks,
    are preferred.
    """
    norm_target = normalize_path(target_cwd)
    if not norm_target:
        return None

    try:
        sessions = run_rex_json(["ls", "--json"]).get("sessions") or []
    except RuntimeError:
        return None

    candidates: list[dict[str, Any]] = []

    for s in sessions:
        sid = s.get("session_id")
        if not sid:
            continue
        label = str(s.get("label") or "")
        try:
            insp = run_rex_json(["session", "inspect", sid, "--json"])
        except RuntimeError:
            continue

        exact_hits = 0
        related_hits = 0
        related_depth = 0
        managed_hits = 0
        distinct_cwds: set[str] = set()

        for win in insp.get("windows", []):
            win_label = win.get("label")
            for layer in win.get("layers", []):
                for blk in layer.get("blocks", []):
                    bid = blk.get("block_id")
                    if not bid:
                        continue
                    proc = run_rex(
                        ["block", "call", "-s", sid, "-b", bid, "process"],
                        check=False,
                        unset_rex_block=True,
                    )
                    if proc.returncode != 0:
                        continue
                    try:
                        proc_info = json.loads(proc.stdout)
                    except json.JSONDecodeError:
                        continue

                    fg = proc_info.get("foreground") or {}
                    fg_cwd = normalize_path(fg.get("cwd"))
                    if fg_cwd:
                        distinct_cwds.add(fg_cwd)

                    block_cwds = {fg_cwd} if fg_cwd else set()
                    for anc in proc_info.get("ancestors") or []:
                        acwd = normalize_path(anc.get("cwd"))
                        if acwd:
                            block_cwds.add(acwd)

                    if norm_target in block_cwds:
                        exact_hits += 1
                        agent_type = detect_agent(proc_info)
                        if is_managed_name(agent_type, win_label, blk.get("label")):
                            managed_hits += 1
                    else:
                        # Only accept a session rooted at an ancestor of pwd, and only
                        # when that ancestor is a project root. Otherwise a home-dir
                        # session would swallow every unopened directory.
                        ancestors = [
                            c
                            for c in block_cwds
                            if is_ancestor_of(c, norm_target) and git_root_cache(c)
                        ]
                        if ancestors:
                            related_hits += 1
                            related_depth = max(related_depth, *(len(c) for c in ancestors))

        if exact_hits == 0 and related_hits == 0:
            continue

        target_name = os.path.basename(norm_target) or norm_target
        candidates.append(
            {
                "session_id": sid,
                "label": label,
                "exact_hits": exact_hits,
                "related_hits": related_hits,
                "related_depth": related_depth,
                "managed_hits": managed_hits,
                "distinct_cwd_count": len(distinct_cwds),
                "label_match": 1 if label.lower() == target_name.lower() else 0,
            }
        )

    if not candidates:
        return None

    exact_pool = [c for c in candidates if c["exact_hits"] > 0]
    if exact_pool:
        best = max(
            exact_pool,
            key=lambda c: (
                c["label_match"],
                -c["distinct_cwd_count"],
                c["managed_hits"],
                c["exact_hits"],
            ),
        )
        best["match"] = "exact"
        return best

    best = max(
        candidates,
        key=lambda c: (
            c["related_depth"],
            -c["distinct_cwd_count"],
            c["label_match"],
            c["related_hits"],
        ),
    )
    best["match"] = "related"
    return best


def resolve_or_create_session(
    explicit_session: str | None,
    *,
    cwd: str | None = None,
    create_if_missing: bool = False,
    first_window_label: str | None = None,
    prefer_cwd_match: bool = False,
) -> dict[str, Any]:
    """Resolve the target Rex session ID.

    Priority:
    1. Explicit --session argument.
    2. When `prefer_cwd_match` is set, an existing session matching `cwd`.
    3. Current Rex session via `rex whoami --json` (when $REX_BLOCK is live).
    4. An existing session matching `cwd` (defaults to current working directory).
    5. If `create_if_missing` is True, create a new Rex session rooted at `cwd`.
    """
    if explicit_session:
        return {"session_id": explicit_session, "source": "explicit", "created": False}

    target_cwd = normalize_path(cwd or os.getcwd()) or os.getcwd()

    if prefer_cwd_match:
        matched = find_session_by_cwd(target_cwd)
        if matched:
            return {
                "session_id": matched["session_id"],
                "label": matched["label"],
                "source": "cwd_match",
                "match": matched.get("match"),
                "created": False,
                "cwd": target_cwd,
            }

    current_sid = get_current_rex_session_id()
    if current_sid:
        return {"session_id": current_sid, "source": "current", "created": False}

    matched = find_session_by_cwd(target_cwd)
    if matched:
        return {
            "session_id": matched["session_id"],
            "label": matched["label"],
            "source": "cwd_match",
            "match": matched.get("match"),
            "created": False,
            "cwd": target_cwd,
        }

    if not create_if_missing:
        return {
            "session_id": None,
            "source": "none",
            "created": False,
            "cwd": target_cwd,
        }

    session_label = os.path.basename(target_cwd) or target_cwd
    cmd = ["new", session_label, "-c", target_cwd, "--json"]
    if first_window_label:
        cmd.extend(["--window", first_window_label])
    created = run_rex_json(cmd)
    sid = created.get("session_id")
    if not sid:
        raise RuntimeError(f"Rex did not return session_id when creating session: {created}")
    init_wins = created.get("initial_windows") or []
    first_win = init_wins[0] if init_wins else {}
    first_blocks = first_win.get("block_ids") or []
    return {
        "session_id": sid,
        "label": session_label,
        "source": "created",
        "created": True,
        "window_id": first_win.get("window_id"),
        "block_id": first_blocks[0] if first_blocks else None,
    }


def resolve_block_labels(
    block_id: str,
    *,
    session_id: str | None = None,
) -> tuple[str | None, str | None, str | None, str | None]:
    """Resolve (session_id, window_id, window_label, block_label) via block & session inspect."""
    cmd = ["block", "inspect", block_id, "--json"]
    if session_id:
        cmd.extend(["-s", session_id])
    # Unset REX_BLOCK when session_id is omitted so cross-session block IDs resolve cleanly.
    insp = run_rex_json(cmd, unset_rex_block=(session_id is None))
    resolved_sid = insp.get("session_id") or session_id
    blk = insp.get("block") or {}
    window_id = blk.get("window_id")
    block_label = blk.get("label")
    window_label = None
    if resolved_sid and window_id:
        sess = run_rex_json(["session", "inspect", resolved_sid, "--json"])
        for win in sess.get("windows", []):
            if win.get("window_id") == window_id:
                window_label = win.get("label")
                break
    return resolved_sid, window_id, window_label, block_label


def get_block_details(
    block_id: str,
    *,
    session_id: str | None = None,
    window_id: str | None = None,
    window_label: str | None = None,
    block_label: str | None = None,
    capture_lines: int = 20,
) -> dict[str, Any]:
    """Collect process, title, child processes, and capture tail for a single Rex block."""
    if session_id is None or block_label is None or (window_id is not None and window_label is None):
        r_sid, r_wid, r_wlabel, r_blabel = resolve_block_labels(block_id, session_id=session_id)
        session_id = session_id or r_sid
        window_id = window_id or r_wid
        window_label = window_label if window_label is not None else r_wlabel
        block_label = block_label if block_label is not None else r_blabel

    scope = ["-s", session_id] if session_id else []
    proc_info = run_rex_json(["block", "call", *scope, "-b", block_id, "process"])
    title_info = run_rex_json(["block", "call", *scope, "-b", block_id, "title"])
    cap = run_rex(["capture", *scope, "-b", block_id, "--trim", "--unwrap"]).stdout

    agent_type = detect_agent(proc_info)
    fg = proc_info.get("foreground") or {}
    pid = fg.get("pid")
    child_pids = get_child_pids(pid) if agent_type else []
    clean_lines = [ln for ln in strip_ansi(cap).splitlines() if ln.strip()]
    tail_lines = clean_lines[-capture_lines:] if capture_lines > 0 else []
    managed = is_managed_name(agent_type, window_label, block_label)

    status = (
        detect_status(agent_type, proc_info, cap)
        if agent_type
        else ("exited" if proc_info.get("last_exit") is not None else "non-agent")
    )

    return {
        "block_id": block_id,
        "session_id": session_id,
        "window_id": window_id,
        "window_label": window_label,
        "block_label": block_label,
        "agent_type": agent_type,
        "managed": managed,
        "is_self": block_id == os.environ.get("REX_BLOCK"),
        "status": status,
        "title": title_info.get("title", ""),
        "pid": pid,
        "child_pids": child_pids,
        "process_name": fg.get("name"),
        "cwd": fg.get("cwd"),
        "last_exit": proc_info.get("last_exit"),
        "tail_preview": tail_lines,
    }


def iter_session_blocks(session_id: str | None = None) -> tuple[str, list[dict[str, Any]]]:
    """Return (session_id, list of block dicts with window and detached metadata)."""
    cmd = ["session", "inspect"]
    if session_id:
        cmd.append(session_id)
    cmd.append("--json")
    session_data = run_rex_json(cmd)
    resolved_sid = session_data.get("session_id")
    items: list[dict[str, Any]] = []
    seen_ids: set[str] = set()
    for win in session_data.get("windows", []):
        win_id = win.get("window_id")
        win_label = win.get("label")
        for layer in win.get("layers", []):
            for blk in layer.get("blocks", []):
                bid = blk.get("block_id")
                if bid:
                    seen_ids.add(bid)
                items.append(
                    {
                        "block_id": bid,
                        "block_label": blk.get("label"),
                        "window_id": win_id,
                        "window_label": win_label,
                    }
                )
    if resolved_sid:
        try:
            listed = run_rex_json(["block", "ls", "-s", resolved_sid, "--json"])
            for blk in listed.get("blocks", []):
                bid = blk.get("block_id")
                if not bid or bid in seen_ids:
                    continue
                seen_ids.add(bid)
                items.append(
                    {
                        "block_id": bid,
                        "block_label": blk.get("label"),
                        "window_id": blk.get("window_id"),
                        "window_label": "",
                    }
                )
        except RuntimeError:
            pass
    return resolved_sid, items


def cmd_list(args: argparse.Namespace) -> int:
    """List subagents in the target, current, or pwd-matched Rex session."""
    session_info = resolve_or_create_session(
        args.session,
        cwd=args.cwd,
        create_if_missing=False,
        prefer_cwd_match=bool(args.cwd),
    )
    resolved_sid = session_info.get("session_id")
    if not resolved_sid:
        if args.json:
            print(
                json.dumps(
                    {
                        "session_id": None,
                        "session_source": "none",
                        "cwd": session_info.get("cwd"),
                        "subagents": [],
                    },
                    ensure_ascii=False,
                    indent=2,
                )
            )
            return 0
        print(
            f"No active Rex session or pwd-matched session found for {session_info.get('cwd')} "
            "(spawn will create one automatically)."
        )
        return 0

    session_id, blocks = iter_session_blocks(resolved_sid)
    subagents: list[dict[str, Any]] = []
    for item in blocks:
        bid = item["block_id"]
        if not bid:
            continue
        try:
            details = get_block_details(
                bid,
                session_id=session_id,
                window_id=item["window_id"],
                window_label=item["window_label"],
                block_label=item["block_label"],
                capture_lines=args.lines,
            )
        except RuntimeError:
            continue

        agent = details["agent_type"]
        if not agent:
            continue
        if not args.include_unmanaged and not details["managed"]:
            continue
        if not args.include_self and details["is_self"]:
            continue
        if not args.include_antigravity and agent == "antigravity":
            continue
        if args.agent and agent != normalize_agent(args.agent):
            continue
        subagents.append(details)

    if args.json:
        print(
            json.dumps(
                {
                    "session_id": session_id,
                    "session_source": session_info.get("source"),
                    "subagents": subagents,
                },
                ensure_ascii=False,
                indent=2,
            )
        )
        return 0

    if not subagents:
        print(f"No matching managed subagents found in session {session_id}.")
        return 0

    print(f"Session: {session_id} ({len(subagents)} subagent(s))")
    print("-" * 100)
    for s in subagents:
        self_tag = " [SELF]" if s["is_self"] else ""
        unmanaged_tag = "" if s["managed"] else " [UNMANAGED]"
        print(
            f"{s['agent_type']:<12} | {s['status']:<7} | {s['block_id']} | "
            f"tab={s['window_label']!r}{self_tag}{unmanaged_tag} | cwd={s['cwd']} | title={s['title']!r}"
        )
    return 0


def cmd_inspect(args: argparse.Namespace) -> int:
    """Inspect a specific subagent block in detail."""
    details = get_block_details(
        args.block_id, session_id=args.session, capture_lines=args.lines
    )
    if args.json:
        print(json.dumps(details, ensure_ascii=False, indent=2))
        return 0

    print(f"Block:   {details['block_id']}")
    print(f"Agent:   {details['agent_type'] or 'non-agent'}")
    print(f"Status:  {details['status']}")
    print(f"Title:   {details['title']}")
    print(f"CWD:     {details['cwd']} (pid={details['pid']})")
    print("--- Tail Output ---")
    for line in details["tail_preview"]:
        print(line)
    return 0


def read_task_text(task: str | None, task_file: str | None) -> str | None:
    """Load task text from inline string or file path."""
    if task is not None:
        return task
    if task_file is not None:
        with open(task_file, "r", encoding="utf-8") as f:
            return f.read().strip()
    return None


TEMP_DIR_CANDIDATES = (".tmp", ".temp", "logs", "tmp", "temp")


def is_git_repo(workspace: str) -> bool:
    """Return True if workspace is inside a git work tree."""
    proc = subprocess.run(
        ["git", "-C", workspace, "rev-parse", "--is-inside-work-tree"],
        text=True,
        capture_output=True,
    )
    return proc.returncode == 0 and proc.stdout.strip() == "true"


def git_ignores_path(workspace: str, rel_path: str) -> bool:
    """Return True if gitignore rules in workspace ignore rel_path."""
    # Check both directory-style ("path/") and file-style ("path") patterns
    for candidate in (f"{rel_path}/", rel_path):
        proc = subprocess.run(
            ["git", "-C", workspace, "check-ignore", "-q", candidate],
            text=True,
            capture_output=True,
        )
        if proc.returncode == 0:
            return True
    return False


def resolve_workspace_temp_dir(workspace: str) -> str:
    """Resolve a gitignored temp directory in workspace by priority: .tmp > .temp > logs > tmp > temp."""
    ws = os.path.abspath(workspace)
    if is_git_repo(ws):
        for name in TEMP_DIR_CANDIDATES:
            if git_ignores_path(ws, name):
                target = os.path.join(ws, name)
                os.makedirs(target, exist_ok=True)
                return target
        raise RuntimeError(
            f"No gitignored temp directory found in {ws} (checked: {', '.join(TEMP_DIR_CANDIDATES)}). "
            "Ask the user whether to add '.tmp/' to .gitignore or specify an explicit --done-file."
        )

    # Non-git workspace: prefer existing candidate, otherwise default to .tmp
    for name in TEMP_DIR_CANDIDATES:
        candidate = os.path.join(ws, name)
        if os.path.isdir(candidate):
            return candidate
    target = os.path.join(ws, ".tmp")
    os.makedirs(target, exist_ok=True)
    return target


def resolve_done_file(
    done_file: str | None,
    auto_done: bool,
    agent_hint: str,
    workspace: str | None = None,
) -> str | None:
    """Resolve or generate a sentinel done-file path in the workspace temp dir and clear any stale file."""
    path = done_file
    if not path and auto_done:
        temp_dir = resolve_workspace_temp_dir(workspace or os.getcwd())
        safe_agent = re.sub(r"[^a-zA-Z0-9_-]", "", agent_hint) or "agent"
        path = os.path.join(temp_dir, f"rex-done-{safe_agent}-{int(time.time())}-{os.getpid()}.json")
    if path:
        path = os.path.abspath(path)
        os.makedirs(os.path.dirname(path), exist_ok=True)
        if os.path.exists(path):
            os.remove(path)
    return path


def attach_completion_contract(task_text: str, done_file: str | None) -> str:
    """Append an explicit completion sentinel instruction to the task prompt."""
    if not done_file:
        return task_text
    return (
        f"{task_text.rstrip()}\n\n"
        "[Completion Contract]\n"
        "Only after ALL work (including any async/background tasks, subagents, builds, or tests) "
        f"has completely finished, write a brief JSON or text summary to: {done_file}\n"
        "Do NOT create this file while any background task is still running."
    )


def read_done_payload(done_file: str) -> Any:
    """Read sentinel file contents, parsing as JSON when valid."""
    with open(done_file, "r", encoding="utf-8") as f:
        raw = f.read().strip()
    if not raw:
        return ""
    try:
        return json.loads(raw)
    except json.JSONDecodeError:
        return raw


def send_prompt_to_block(
    block_id: str,
    text: str,
    *,
    workspace: str | None = None,
    session_id: str | None = None,
) -> str | None:
    """Send prompt text into a terminal block and press Enter once.

    For multi-line or long prompts (>=200 chars), writes the prompt to a file in the
    workspace temp dir and sends a single-line pointer so TUIs never split or drop lines.
    Returns the handoff task file path if one was created, else None.
    """
    task_handoff_file: str | None = None
    payload = text

    if "\n" in text or len(text) >= 200:
        if workspace:
            try:
                temp_dir = resolve_workspace_temp_dir(workspace)
                task_handoff_file = os.path.join(
                    temp_dir, f"rex-task-{int(time.time())}-{os.getpid()}.md"
                )
                with open(task_handoff_file, "w", encoding="utf-8") as f:
                    f.write(text.rstrip() + "\n")
                payload = f"Please read and strictly follow the task handoff file (including all constraints and the Completion Contract): {task_handoff_file}"
            except RuntimeError:
                # Fallback if workspace has no gitignored temp dir: use bracketed paste
                payload = f"\x1b[200~{text}\x1b[201~"
        else:
            payload = f"\x1b[200~{text}\x1b[201~"

    scope = ["-s", session_id] if session_id else []
    run_rex(["send", *scope, "-b", block_id], stdin_text=payload)
    time.sleep(0.35 if payload.startswith("\x1b[200~") else 0.25)
    run_rex(["send-key", *scope, "-b", block_id, "enter"])
    return task_handoff_file


def wait_for_idle(
    block_id: str,
    agent_type: str,
    *,
    timeout: float = 180.0,
    interval: float = 2.0,
    lines: int = 30,
    session_id: str | None = None,
) -> dict[str, Any]:
    """Poll until the subagent block reaches 'idle' or 'exited', or timeout."""
    deadline = time.monotonic() + timeout
    last_details: dict[str, Any] = {}
    while True:
        last_details = get_block_details(
            block_id, session_id=session_id, capture_lines=lines
        )
        if last_details["status"] in ("idle", "exited"):
            return last_details
        if time.monotonic() >= deadline:
            last_details["timed_out"] = True
            return last_details
        time.sleep(interval)


def cmd_spawn(args: argparse.Namespace) -> int:
    """Spawn a new subagent in a Rex tab or split pane."""
    agent = normalize_agent(args.agent)
    spec = load_agent_specs()[agent]
    legacy_override = (
        agent == "antigravity" and args.allow_antigravity
    ) or (agent == "deepseek-harness" and args.allow_dsh)
    if not spec["enabled"] and not (getattr(args, "allow_disabled", False) or legacy_override):
        legacy_flag = {"antigravity": " or --allow-antigravity", "deepseek-harness": " or --allow-dsh"}.get(agent, "")
        raise RuntimeError(
            f"{agent} is disabled in {agent_config_path()}. "
            f"Edit this config (or set {CONFIG_ENV_VAR}) or pass --allow-disabled{legacy_flag} to override."
        )

    label = format_managed_label(agent, args.topic, args.label)
    cwd = os.path.abspath(args.cwd or os.getcwd())
    task_text = read_task_text(args.task, args.task_file)
    done_file = resolve_done_file(args.done_file, args.auto_done, agent, workspace=cwd) if task_text else None
    final_prompt = attach_completion_contract(task_text, done_file) if task_text else None

    # Build the CLI launch command
    if args.yolo:
        yolo_cli = spec.get("yolo_cli")
        if not yolo_cli:
            raise ValueError(f"--yolo is not supported for agent '{agent}'")
        cli_parts = list(yolo_cli)
    else:
        cli_parts = list(spec["cli"])
    model = args.model if args.model is not None else spec.get("default_model")
    if model:
        cli_parts.extend([spec["model_flag"], model])

    # Resolve the target session: explicit -> cwd (if --cwd given) -> current -> cwd -> create
    session_info = resolve_or_create_session(
        args.session,
        cwd=cwd,
        create_if_missing=True,
        prefer_cwd_match=bool(args.cwd),
    )
    session_id = session_info["session_id"]

    launch_line = " ".join(
        shlex_quote(p) for p in cli_parts
    )
    if getattr(args, "detached", False) and (args.split or getattr(args, "window", False)):
        raise ValueError("Cannot combine --detached with --window or --split")

    spawn_theme = resolve_spawn_theme(getattr(args, "conv_id", None))

    # Open a visible Rex desktop tab by default so users can inspect progress directly;
    # use --detached for background blocks or --split for inline splits.
    if args.split:
        target = args.target_block or session_info.get("block_id") or os.environ.get("REX_BLOCK")
        if not target:
            raise RuntimeError("--target-block (or REX_BLOCK env) is required with --split")
        target_session = resolve_block_labels(target)[0]
        if target_session != session_id:
            raise RuntimeError(
                f"--split anchor {target} belongs to session {target_session}, "
                f"but the target session is {session_id}. Pass --target-block in that session "
                "or drop --split to open a new block."
            )
        created = run_rex_json([
            "split",
            "-b",
            target,
            f"--split={args.split}",
            "-c",
            cwd,
            "--label",
            label,
            "--focus=false",
            "--json",
        ])
        block_ids = created.get("block_ids") or []
        if not block_ids:
            raise RuntimeError(f"Rex did not return block_ids: {created}")
        block_id = block_ids[0]
        window_id = created.get("window_id")
        placement = "placed"
        time.sleep(0.4)
        apply_block_theme_safe(block_id, spawn_theme, session_id=session_id)
        send_prompt_to_block(block_id, launch_line, session_id=session_id)
    elif getattr(args, "detached", False):
        cols = max(20, int(getattr(args, "cols", 120) or 120))
        rows = max(8, int(getattr(args, "rows", 36) or 36))
        block_options: dict[str, Any] = {
            "cwd": cwd,
            "size": {"columns": cols, "rows": rows},
            "initial_input": f"{launch_line}\n",
            "exit": {"on_completion": False},
        }
        if spawn_theme:
            block_options["theme"] = spawn_theme
        payload = {
            "session_id": session_id,
            "flavor": "com.superlogical.terminal.shell",
            "label": label,
            "options": block_options,
        }
        created = run_rex_json(["api", "call", "session.new_block", json.dumps(payload, ensure_ascii=False)])
        block_id = created.get("block_id")
        if not block_id:
            raise RuntimeError(f"Rex did not return block_id: {created}")
        window_id = None
        placement = "detached"
    else:
        created = run_rex_json(["window", "new", "-s", session_id, label, "-c", cwd, "--focus=false", "--json"])
        block_ids = created.get("block_ids") or []
        if not block_ids:
            raise RuntimeError(f"Rex did not return block_ids: {created}")
        block_id = block_ids[0]
        window_id = created.get("window_id")
        placement = "placed"
        time.sleep(0.4)
        apply_block_theme_safe(block_id, spawn_theme, session_id=session_id)
        send_prompt_to_block(block_id, launch_line, session_id=session_id)

    result: dict[str, Any] = {
        "agent_type": agent,
        "block_id": block_id,
        "session_id": session_id,
        "session_source": session_info.get("source"),
        "window_id": window_id,
        "placement": placement,
        "label": label,
        "cwd": cwd,
        "model": model or "default",
        "command": launch_line,
    }
    if done_file:
        result["done_file"] = done_file

    record_block_event_safe(
        block_id,
        last_action="spawn",
        session_id=session_id,
        window_id=window_id,
        placement=placement,
        label=label,
        topic=args.topic or (label.split(" - ", 1)[1] if " - " in label else label),
        agent_type=agent,
        cwd=cwd,
        model=result["model"],
        conv_id=getattr(args, "conv_id", None),
        task_text=task_text,
        done_file=done_file,
        status_hint="spawned",
    )

    if args.wait_ready or final_prompt:
        deadline = time.monotonic() + args.ready_timeout
        ready = False
        consecutive_idle = 0
        consecutive_approval = 0
        last_status = "unknown"
        while time.monotonic() < deadline:
            try:
                details = get_block_details(block_id, session_id=session_id, capture_lines=15)
                last_status = details["status"]
                if details["agent_type"] == agent and last_status == "idle":
                    consecutive_idle += 1
                    consecutive_approval = 0
                    if consecutive_idle >= 2:
                        ready = True
                        break
                elif last_status == "waiting_approval":
                    consecutive_idle = 0
                    consecutive_approval += 1
                    if consecutive_approval >= 2:
                        break
                else:
                    consecutive_idle = 0
                    consecutive_approval = 0
                    if last_status in ("exited", "error"):
                        break
            except RuntimeError:
                consecutive_idle = 0
                consecutive_approval = 0
            time.sleep(1.5)
        result["ready"] = ready

        if not ready:
            if last_status == "waiting_approval":
                raise RuntimeError(
                    f"Spawned {agent} ({block_id}) is paused at a trust/approval prompt (status=waiting_approval); "
                    f"inspect with `inspect {block_id}`, approve with `approve {block_id}`, then run `send {block_id}`."
                )
            raise RuntimeError(
                f"Spawned {agent} ({block_id}) did not become ready (status={last_status}) within {args.ready_timeout}s; "
                f"inspect with `inspect {block_id}` or close with `stop {block_id} --close`."
            )

        if final_prompt:
            handoff = send_prompt_to_block(
                block_id, final_prompt, workspace=cwd, session_id=session_id
            )
            result["task_sent"] = True
            if handoff:
                result["task_file"] = handoff
            if args.wait:
                time.sleep(1.5)
                result["final_state"] = wait_for_idle(
                    block_id, agent, timeout=args.timeout, lines=args.lines, session_id=session_id
                )

    if args.json:
        print(json.dumps(result, ensure_ascii=False, indent=2))
    else:
        print(f"Spawned {agent} in block {block_id} (tab={label!r}, model={result['model']})")
    return 0


def shlex_quote(value: str) -> str:
    """Quote a shell argument safely."""
    import shlex

    return shlex.quote(value)


def cmd_send(args: argparse.Namespace) -> int:
    """Send a task/prompt to an existing subagent block."""
    task_text = read_task_text(args.task, args.task_file)
    if not task_text:
        raise ValueError("Provide --task or --task-file")

    details = get_block_details(
        args.block_id, session_id=args.session, capture_lines=15
    )
    agent = details["agent_type"]
    if not agent:
        raise RuntimeError(f"Block {args.block_id} is not running a recognized agent.")
    if not details["managed"] and not args.allow_unmanaged:
        prefix = load_agent_specs()[agent]["prefix"]
        raise RuntimeError(
            f"Block {args.block_id} (tab={details['window_label']!r}) is not a managed subagent "
            f"(expected '{prefix} - <name>'). Refusing to touch user-renamed/unmanaged pane."
        )
    if details["status"] in ("busy", "error", "exited", "waiting_approval") and not args.force:
        raise RuntimeError(
            f"Block {args.block_id} ({agent}) is currently {details['status']}. "
            "Inspect/approve/wait for it or pass --force."
        )

    ws = details.get("cwd") or os.getcwd()
    done_file = resolve_done_file(
        args.done_file,
        args.auto_done,
        agent,
        workspace=ws,
    )
    final_prompt = attach_completion_contract(task_text, done_file)
    handoff = send_prompt_to_block(
        args.block_id,
        final_prompt,
        workspace=ws,
        session_id=details.get("session_id"),
    )
    out: dict[str, Any] = {
        "block_id": args.block_id,
        "agent_type": agent,
        "task_sent": True,
    }
    if handoff:
        out["task_file"] = handoff
    if done_file:
        out["done_file"] = done_file

    record_block_event_safe(
        args.block_id,
        last_action="send",
        session_id=details.get("session_id"),
        window_id=details.get("window_id"),
        label=details.get("block_label"),
        agent_type=agent,
        cwd=ws,
        conv_id=getattr(args, "conv_id", None),
        task_text=task_text,
        done_file=done_file,
        status_hint=details.get("status"),
    )

    if args.wait:
        time.sleep(1.5)
        out["final_state"] = wait_for_idle(
            args.block_id,
            agent,
            timeout=args.timeout,
            lines=args.lines,
            session_id=details.get("session_id"),
        )

    if args.json:
        print(json.dumps(out, ensure_ascii=False, indent=2))
    else:
        print(f"Sent task to {agent} ({args.block_id}).")
        if "final_state" in out:
            st = out["final_state"]
            print(f"Status: {st['status']} (timed_out={st.get('timed_out', False)})")
            for ln in st.get("tail_preview", []):
                print(ln)
    return 0


def cmd_wait(args: argparse.Namespace) -> int:
    """Wait until a subagent finishes its current turn."""
    details = get_block_details(
        args.block_id, session_id=args.session, capture_lines=15
    )
    agent = details["agent_type"] or "unknown"
    final_state = wait_for_idle(
        args.block_id,
        agent,
        timeout=args.timeout,
        interval=args.interval,
        lines=args.lines,
        session_id=details.get("session_id"),
    )
    if args.json:
        print(json.dumps(final_state, ensure_ascii=False, indent=2))
    else:
        print(f"Block {args.block_id} ({agent}) -> {final_state['status']}")
        for ln in final_state.get("tail_preview", []):
            print(ln)
    return 0


def cmd_watch(args: argparse.Namespace) -> int:
    """Watch a subagent for true completion (via done-file or child-process + debounce fallback)."""
    deadline = time.monotonic() + args.timeout
    done_file = os.path.abspath(args.done_file) if args.done_file else None
    last_tail_sig: str | None = None
    stable_since: float | None = None

    reason = "timeout"
    completed = False
    done_payload: Any = None
    last_details: dict[str, Any] = {}
    approval_hits = 0

    # Resolve the owning session once so polling stays scoped and cheap.
    session_id = args.session
    if not session_id:
        try:
            session_id = resolve_block_labels(args.block_id)[0]
        except RuntimeError:
            session_id = None

    while True:
        last_details = get_block_details(
            args.block_id, session_id=session_id, capture_lines=args.lines
        )
        status = last_details["status"]

        if status == "waiting_approval":
            approval_hits += 1
            if approval_hits >= 2:
                reason = "waiting_approval"
                break
        else:
            approval_hits = 0

        if done_file:
            if os.path.exists(done_file) and os.path.getsize(done_file) > 0:
                time.sleep(0.5)
                done_payload = read_done_payload(done_file)
                completed = True
                reason = "done_file"
                break
            if status == "exited":
                reason = "exited"
                break
        else:
            if status == "exited":
                completed = True
                reason = "exited"
                break
            has_children = bool(last_details.get("child_pids")) and not args.ignore_children
            tail_sig = "\n".join(last_details.get("tail_preview") or [])
            now = time.monotonic()
            if status == "idle" and not has_children:
                if tail_sig == last_tail_sig:
                    if stable_since is not None and (now - stable_since) >= args.debounce:
                        completed = True
                        reason = "idle_debounced"
                        break
                else:
                    last_tail_sig = tail_sig
                    stable_since = now
            else:
                last_tail_sig = tail_sig
                stable_since = None

        if time.monotonic() >= deadline:
            break
        time.sleep(args.interval)

    result: dict[str, Any] = {
        "block_id": args.block_id,
        "agent_type": last_details.get("agent_type"),
        "completed": completed,
        "reason": reason,
        "block_state": last_details,
    }
    if done_file:
        result["done_file"] = done_file
        if done_payload is not None:
            result["done_payload"] = done_payload

    record_block_event_safe(
        args.block_id,
        last_action="watch",
        session_id=session_id or last_details.get("session_id"),
        window_id=last_details.get("window_id"),
        label=last_details.get("block_label"),
        agent_type=last_details.get("agent_type"),
        cwd=last_details.get("cwd"),
        done_file=done_file,
        status_hint=f"completed={completed} reason={reason}",
    )

    if args.json:
        print(json.dumps(result, ensure_ascii=False, indent=2))
    else:
        print(f"Watch {args.block_id} ({result['agent_type']}): completed={completed} reason={reason}")
        if done_payload is not None:
            print(f"Done payload: {done_payload}")
    return 0 if completed else 2


def cmd_approve(args: argparse.Namespace) -> int:
    """Approve an interactive permission/confirmation prompt on a subagent block."""
    details = get_block_details(
        args.block_id, session_id=args.session, capture_lines=15
    )
    if not details["managed"] and not args.allow_unmanaged:
        raise RuntimeError(
            f"Block {args.block_id} (tab={details['window_label']!r}) is not a managed subagent. "
            "Refusing to send approval to user-managed pane without --allow-unmanaged."
        )
    scope = ["-s", details["session_id"]] if details.get("session_id") else []
    if args.text:
        run_rex(["send", *scope, "-b", args.block_id], stdin_text=args.text)
        time.sleep(0.15)
    run_rex(["send-key", *scope, "-b", args.block_id, args.key])
    record_block_event_safe(
        args.block_id,
        last_action="approve",
        session_id=details.get("session_id"),
        window_id=details.get("window_id"),
        label=details.get("block_label"),
        agent_type=details.get("agent_type"),
        cwd=details.get("cwd"),
        status_hint="approved",
    )
    if args.json:
        print(json.dumps({"block_id": args.block_id, "approved": True, "key": args.key, "text": args.text}, ensure_ascii=False))
    else:
        print(f"Sent approval ({args.text or args.key}) to {args.block_id}.")
    return 0


def cmd_temp_dir(args: argparse.Namespace) -> int:
    """Resolve the gitignored temp directory for a workspace."""
    ws = os.path.abspath(args.cwd or os.getcwd())
    temp_dir = resolve_workspace_temp_dir(ws)
    if args.json:
        print(json.dumps({"workspace": ws, "temp_dir": temp_dir}, ensure_ascii=False, indent=2))
    else:
        print(temp_dir)
    return 0


def cmd_stop(args: argparse.Namespace) -> int:
    """Interrupt or close one or more subagent blocks."""
    target_ids: list[str] = list(args.block_ids or [])

    if args.all:
        session_info = resolve_or_create_session(
            args.session,
            cwd=args.cwd,
            create_if_missing=False,
            prefer_cwd_match=bool(args.cwd),
        )
        resolved_sid = session_info.get("session_id")
        if not resolved_sid:
            raise RuntimeError(
                f"No active Rex session or pwd-matched session found for {session_info.get('cwd')}"
            )
        _, blocks = iter_session_blocks(resolved_sid)
        target_agent = normalize_agent(args.agent) if args.agent else None
        for item in blocks:
            bid = item.get("block_id")
            if not bid:
                continue
            try:
                details = get_block_details(
                    bid,
                    session_id=resolved_sid,
                    window_id=item.get("window_id"),
                    window_label=item.get("window_label"),
                    block_label=item.get("block_label"),
                    capture_lines=5,
                )
            except RuntimeError:
                continue
            if not details["agent_type"] or details["is_self"]:
                continue
            if not details["managed"] and not args.allow_unmanaged:
                continue
            if target_agent and details["agent_type"] != target_agent:
                continue
            if args.idle_only and details["status"] != "idle":
                continue
            if bid not in target_ids:
                target_ids.append(bid)
    elif not target_ids:
        raise ValueError("Provide one or more block_ids, or pass --all.")

    action = "closed" if args.close else "interrupted"
    succeeded: list[str] = []
    succeeded_details: dict[str, dict[str, Any]] = {}
    errors: list[dict[str, str]] = []

    for bid in target_ids:
        try:
            details = get_block_details(bid, capture_lines=5)
            if not details["managed"] and not args.allow_unmanaged:
                raise RuntimeError(
                    f"Block {bid} (tab={details['window_label']!r}) is not a managed subagent. "
                    "Refusing to stop/close user-managed pane without --allow-unmanaged."
                )
            scope = ["-s", details["session_id"]] if details.get("session_id") else []
            if args.close:
                run_rex(["block", "close", *scope, bid])
            else:
                run_rex(["send-key", *scope, "-b", bid, "ctrl+c"])
            succeeded.append(bid)
            succeeded_details[bid] = details
        except Exception as exc:
            errors.append({"block_id": bid, "error": str(exc)})

    for bid in succeeded:
        details = succeeded_details.get(bid) or {}
        record_block_event_safe(
            bid,
            last_action="close" if args.close else "interrupt",
            session_id=details.get("session_id"),
            window_id=details.get("window_id"),
            label=details.get("block_label"),
            agent_type=details.get("agent_type"),
            cwd=details.get("cwd"),
            status_hint=action,
            closed=bool(args.close),
        )

    if args.json:
        print(
            json.dumps(
                {"action": action, "succeeded": succeeded, "errors": errors},
                ensure_ascii=False,
                indent=2,
            )
        )
    else:
        for bid in succeeded:
            print(f"Block {bid} {action}.")
        for err in errors:
            print(f"Error ({err['block_id']}): {err['error']}", file=sys.stderr)

    return 1 if errors and not succeeded else 0


def build_parser() -> argparse.ArgumentParser:
    raw = argparse.RawDescriptionHelpFormatter
    parser = argparse.ArgumentParser(
        prog="subagent_ctl.py",
        description=(
            "Rex Superagent Subagent Controller.\n\n"
            "Agent routing config: $REX_SUPERAGENT_CONFIG or ~/.rex-superagent/agents.json.\n"
            "Missing/invalid user config falls back to the bundled config/agents.default.json.\n"
            "Use agents --json before dispatch; init-config creates defaults without overwriting existing files.\n\n"
            "Rex CLI lookup order:\n"
            "  REX_BIN -> PATH -> macOS RexServer/Versions/{Current,*} -> ~/.local/bin -> system bin dirs\n\n"
            "Session resolution order (list/spawn/stop --all):\n"
            "  1. --session\n"
            "  2. Explicit --cwd match against existing sessions (including parent git repo root)\n"
            "  3. $REX_BLOCK current session\n"
            "  4. Current pwd match against existing sessions\n"
            "  5. spawn only: auto-create session labeled with directory basename (list returns session_source='none')\n\n"
            "Block commands (inspect/send/wait/watch/approve/stop <block_id>) auto-resolve their session via block inspect.\n"
            "Managed tabs follow '<Prefix> - <topic>' using configured prefixes; user-renamed or personal tabs are unmanaged\n"
            "and refused by send/approve/stop unless --allow-unmanaged is explicitly passed."
        ),
        epilog=(
            "Examples:\n"
            "  subagent_ctl.py agents --json\n"
            "  subagent_ctl.py init-config --json\n"
            "  subagent_ctl.py list --json\n"
            "  subagent_ctl.py temp-dir --cwd /path/to/repo --json\n"
            "  subagent_ctl.py spawn --agent opencode --cwd /path/to/repo --topic EditRouter --wait-ready --auto-done --task '...' --json\n"
            "  subagent_ctl.py send <block_id> --task '...' --auto-done --json\n"
            "  subagent_ctl.py watch <block_id> --done-file <path> --timeout 600 --json\n"
            "  subagent_ctl.py approve <block_id> --json\n"
            "  subagent_ctl.py stop <block_id> --close\n\n"
            "Run `subagent_ctl.py <subcommand> --help` for full options and behavior of each subcommand."
        ),
        formatter_class=raw,
    )
    sub = parser.add_subparsers(dest="command", required=True)

    p_agents = sub.add_parser("agents", help="Show effective agent configuration and routing roles")
    p_agents.add_argument("--json", action="store_true", help="Output JSON including config_path and config_exists")
    p_agents.set_defaults(func=cmd_agents)

    p_config = sub.add_parser("init-config", help="Initialize agent config; preserve existing files unless --force")
    p_config.add_argument("--path", help="Target path (default: $REX_SUPERAGENT_CONFIG or ~/.rex-superagent/agents.json)")
    p_config.add_argument("--force", action="store_true", help="Explicitly reset an existing config to defaults")
    p_config.add_argument("--json", action="store_true", help="Output created/skipped status and path")
    p_config.set_defaults(func=cmd_init_config)

    p_list = sub.add_parser(
        "list",
        help="List managed subagents in current, pwd-matched, or specified Rex session",
        description=(
            "List managed subagents with block_id, agent_type, status (idle|busy|waiting_approval|error|exited), "
            "title, cwd, child_pids, and tail_preview. Automatically excludes non-agent panes, antigravity, "
            "$REX_BLOCK, and unmanaged tabs. Does not create a session when none matches (returns session_source='none')."
        ),
        formatter_class=raw,
    )
    p_list.add_argument("--session", help="Target session ID")
    p_list.add_argument("--cwd", help="Working directory used for pwd-matched session lookup (takes priority over $REX_BLOCK)")
    p_list.add_argument("--agent", help="Filter by agent type")
    p_list.add_argument("--include-unmanaged", action="store_true", help="Include user-renamed/unmanaged agent panes")
    p_list.add_argument("--include-antigravity", action="store_true", help="Include antigravity panes")
    p_list.add_argument("--include-self", action="store_true", help="Include current $REX_BLOCK")
    p_list.add_argument("--lines", type=int, default=12, help="Tail lines per subagent (default: 12)")
    p_list.add_argument("--json", action="store_true", help="Output JSON")
    p_list.set_defaults(func=cmd_list)

    p_insp = sub.add_parser(
        "inspect",
        help="Inspect a specific subagent block (status, cwd, child_pids, recent output)",
        description="Inspect a specific Rex block by ID. Automatically resolves owning session unless --session is given.",
        formatter_class=raw,
    )
    p_insp.add_argument("block_id", help="Rex block ID")
    p_insp.add_argument("--session", help="Session that holds the block (optional; auto-resolved)")
    p_insp.add_argument("--lines", type=int, default=40, help="Tail lines to include (default: 40)")
    p_insp.add_argument("--json", action="store_true", help="Output JSON")
    p_insp.set_defaults(func=cmd_inspect)

    p_spawn = sub.add_parser(
        "spawn",
        help="Spawn a new managed subagent tab/split in Rex",
        description=(
            "Spawn a managed subagent tab (or split via --split) in the resolved session (auto-creating a session if needed).\n"
            "Result includes session_id and session_source (explicit|current|cwd_match|created).\n"
            "Default codex CLI: `codex -s workspace-write -a never -c sandbox_workspace_write.network_access=true` "
            "(read-only outside workspace, network enabled, no approval popups, .git/.codex protected). Pass --yolo only "
            "when writing outside workspace, modifying .git, or accessing restricted sockets.\n"
            "When --split is used, anchor block must belong to the target session (defaults to new session's initial block, then $REX_BLOCK).\n"
            "When --auto-done or --done-file is set, appends [Completion Contract] to the prompt."
        ),
        epilog=(
            "Example:\n"
            "  subagent_ctl.py spawn --agent opencode --cwd /path/to/repo --topic EditRouter \\\n"
            "    --wait-ready --auto-done --task 'Implement ...' --json"
        ),
        formatter_class=raw,
    )
    p_spawn.add_argument("--agent", required=True, help="Agent type: claude-code, codex, opencode, pi, deepseek-harness (dsh), antigravity")
    p_spawn.add_argument("--cwd", help="Working directory (default: current directory)")
    p_spawn.add_argument("--topic", help="Short task topic; formatted as '<Prefix> - <topic>'")
    p_spawn.add_argument("--label", help="Explicit managed label (must match '<Prefix> - <name>')")
    p_spawn.add_argument("--model", help="Optional model override (defaults to agent config)")
    p_spawn.add_argument(
        "--yolo",
        action="store_true",
        help="Launch codex with --yolo (bypasses approvals and sandbox; whole-device scope)",
    )
    p_spawn.add_argument("--session", help="Target session ID (when creating a new tab)")
    p_spawn.add_argument(
        "--conv-id",
        help="Conversation ID to bind in the registry (default: $REX_SUPERAGENT_CONVERSATION_ID / $ANTIGRAVITY_CONVERSATION_ID / $OPENCODE_SESSION_ID)",
    )
    p_spawn.add_argument("--window", action="store_true", help="Open a visible tab in Rex desktop (default)")
    p_spawn.add_argument("--detached", action="store_true", help="Create a detached background block without touching Rex desktop layout")
    p_spawn.add_argument("--cols", type=int, default=120, help="Initial terminal columns for --detached blocks (default: 120)")
    p_spawn.add_argument("--rows", type=int, default=36, help="Initial terminal rows for --detached blocks (default: 36)")
    p_spawn.add_argument("--split", choices=["right", "left", "above", "below"], help="Split instead of detached block")
    p_spawn.add_argument("--target-block", help="Block ID to split from (defaults to initial block / $REX_BLOCK)")
    p_spawn.add_argument("--task", help="Initial prompt to send once ready")
    p_spawn.add_argument("--task-file", help="File containing initial prompt")
    p_spawn.add_argument("--done-file", help="Sentinel file path for completion contract")
    p_spawn.add_argument("--auto-done", action="store_true", help="Auto-generate a sentinel file in gitignored workspace temp dir")
    p_spawn.add_argument("--wait-ready", action="store_true", help="Wait until agent prompt is ready (exits early on waiting_approval)")
    p_spawn.add_argument("--ready-timeout", type=float, default=30.0, help="Seconds to wait for agent startup (default: 30)")
    p_spawn.add_argument("--wait", action="store_true", help="Wait synchronously for initial task completion")
    p_spawn.add_argument("--timeout", type=float, default=180.0, help="Task wait timeout in seconds (default: 180)")
    p_spawn.add_argument("--lines", type=int, default=30, help="Tail lines after wait (default: 30)")
    p_spawn.add_argument("--allow-antigravity", action="store_true", help="Allow spawning antigravity as subagent (disabled by default)")
    p_spawn.add_argument("--allow-disabled", action="store_true", help="Temporarily allow any agent disabled in the effective config")
    p_spawn.add_argument(
        "--allow-dsh",
        "--allow-deepseek-harness",
        dest="allow_dsh",
        action="store_true",
        help="Allow spawning deepseek-harness / dsh (disabled by default)",
    )
    p_spawn.add_argument(
        "--allow-claude",
        action="store_true",
        help="Deprecated no-op (claude-code is enabled by default)",
    )
    p_spawn.add_argument("--json", action="store_true", help="Output JSON")
    p_spawn.set_defaults(func=cmd_spawn)

    p_send = sub.add_parser(
        "send",
        help="Send a follow-up task to an existing managed subagent block",
        description=(
            "Send a prompt to an idle managed subagent. Refuses unmanaged/user-renamed tabs by default.\n"
            "Use --auto-done or --done-file to attach [Completion Contract] and pair with `watch`."
        ),
        epilog=(
            "Example:\n"
            "  subagent_ctl.py send <block_id> --task 'Continue with ...' --auto-done --json"
        ),
        formatter_class=raw,
    )
    p_send.add_argument("block_id", help="Target Rex block ID")
    p_send.add_argument("--session", help="Session that holds the block (optional; auto-resolved)")
    p_send.add_argument(
        "--conv-id",
        help="Conversation ID to bind in the registry (default: $REX_SUPERAGENT_CONVERSATION_ID / $ANTIGRAVITY_CONVERSATION_ID / $OPENCODE_SESSION_ID)",
    )
    p_send.add_argument("--task", help="Prompt text to send")
    p_send.add_argument("--task-file", help="Read prompt text from file")
    p_send.add_argument("--done-file", help="Sentinel file path for completion contract")
    p_send.add_argument("--auto-done", action="store_true", help="Auto-generate a sentinel file in gitignored workspace temp dir")
    p_send.add_argument("--force", action="store_true", help="Send even if subagent appears busy")
    p_send.add_argument("--allow-unmanaged", action="store_true", help="Allow sending to unmanaged/user-renamed panes")
    p_send.add_argument("--wait", action="store_true", help="Wait synchronously for subagent to return to idle")
    p_send.add_argument("--timeout", type=float, default=180.0, help="Wait timeout in seconds (default: 180)")
    p_send.add_argument("--lines", type=int, default=30, help="Tail lines after wait (default: 30)")
    p_send.add_argument("--json", action="store_true", help="Output JSON")
    p_send.set_defaults(func=cmd_send)

    p_wait = sub.add_parser(
        "wait",
        help="Synchronously wait for a short task to return to idle (no sentinel)",
        description="Poll until the block reaches idle/exited or times out. For async tasks with sentinel files, prefer `watch`.",
        formatter_class=raw,
    )
    p_wait.add_argument("block_id", help="Target Rex block ID")
    p_wait.add_argument("--session", help="Session that holds the block (optional; auto-resolved)")
    p_wait.add_argument("--timeout", type=float, default=180.0, help="Timeout in seconds (default: 180)")
    p_wait.add_argument("--interval", type=float, default=2.0, help="Polling interval in seconds (default: 2)")
    p_wait.add_argument("--lines", type=int, default=40, help="Tail lines to return (default: 40)")
    p_wait.add_argument("--json", action="store_true", help="Output JSON")
    p_wait.set_defaults(func=cmd_wait)

    p_watch = sub.add_parser(
        "watch",
        help="Watch a subagent for true completion (designed for async background wakeup)",
        description=(
            "Monitor a subagent until completion, error, exited, waiting_approval, or timeout.\n"
            "Recommended: pass --done-file from `spawn`/`send --auto-done` to avoid false-idle when subagents spawn background jobs.\n"
            "Fallback (without --done-file): requires status=='idle' + no child PIDs + output stable for --debounce seconds."
        ),
        epilog=(
            "Example (run in background for async callback):\n"
            "  subagent_ctl.py watch <block_id> --done-file /path/to/repo/.tmp/rex-done-....json --timeout 600 --json"
        ),
        formatter_class=raw,
    )
    p_watch.add_argument("block_id", help="Target Rex block ID")
    p_watch.add_argument("--session", help="Session that holds the block (optional; auto-resolved)")
    p_watch.add_argument("--done-file", help="Sentinel file path to wait for (recommended)")
    p_watch.add_argument("--timeout", type=float, default=600.0, help="Timeout in seconds (default: 600)")
    p_watch.add_argument("--interval", type=float, default=2.0, help="Polling interval in seconds (default: 2)")
    p_watch.add_argument("--debounce", type=float, default=6.0, help="Idle stability window in seconds in fallback mode (default: 6)")
    p_watch.add_argument("--ignore-children", action="store_true", help="Ignore child PIDs in fallback mode")
    p_watch.add_argument("--lines", type=int, default=40, help="Tail lines to return (default: 40)")
    p_watch.add_argument("--json", action="store_true", help="Output JSON")
    p_watch.set_defaults(func=cmd_watch)

    p_approve = sub.add_parser(
        "approve",
        help="Approve an interactive confirmation / trust-directory prompt in a subagent pane",
        description="Send optional text (e.g. --text y) and key (default: enter) to confirm a waiting_approval prompt.",
        epilog=(
            "Examples:\n"
            "  subagent_ctl.py approve <block_id> --json\n"
            "  subagent_ctl.py approve <block_id> --text y --json"
        ),
        formatter_class=raw,
    )
    p_approve.add_argument("block_id", help="Target Rex block ID")
    p_approve.add_argument("--session", help="Session that holds the block (optional; auto-resolved)")
    p_approve.add_argument("--text", help="Optional text to type before pressing key (e.g. 'y')")
    p_approve.add_argument("--key", default="enter", help="Key to press (default: enter)")
    p_approve.add_argument("--allow-unmanaged", action="store_true", help="Allow approving unmanaged panes")
    p_approve.add_argument("--json", action="store_true", help="Output JSON")
    p_approve.set_defaults(func=cmd_approve)

    p_temp = sub.add_parser(
        "temp-dir",
        help="Resolve and create gitignored workspace temp dir (.tmp > .temp > logs > tmp > temp)",
        description=(
            "Find and create the highest-priority gitignored temp directory in the workspace: "
            ".tmp > .temp > logs > tmp > temp. In a Git repo, errors out if none of the 5 is ignored "
            "instead of silently creating untracked files."
        ),
        formatter_class=raw,
    )
    p_temp.add_argument("--cwd", help="Workspace directory (default: current directory)")
    p_temp.add_argument("--json", action="store_true", help="Output JSON")
    p_temp.set_defaults(func=cmd_temp_dir)

    p_stop = sub.add_parser(
        "stop",
        help="Interrupt (Ctrl+C) or close (--close) one or more managed subagent blocks",
        description="Interrupt or close specific block_ids, or batch-target managed subagents with --all [--idle-only] [--agent].",
        epilog=(
            "Examples:\n"
            "  subagent_ctl.py stop <block_id>\n"
            "  subagent_ctl.py stop <id1> <id2> --close\n"
            "  subagent_ctl.py stop --all --idle-only --close"
        ),
        formatter_class=raw,
    )
    p_stop.add_argument("block_ids", nargs="*", help="Target Rex block ID(s)")
    p_stop.add_argument("--all", action="store_true", help="Target all managed subagents in session")
    p_stop.add_argument("--agent", help="Filter by agent type when using --all")
    p_stop.add_argument("--idle-only", action="store_true", help="Only target idle subagents when using --all")
    p_stop.add_argument("--session", help="Target session ID when using --all")
    p_stop.add_argument("--cwd", help="Working directory used for pwd-matched session lookup when using --all")
    p_stop.add_argument("--close", action="store_true", help="Close the block(s) instead of sending Ctrl+C")
    p_stop.add_argument("--allow-unmanaged", action="store_true", help="Allow stopping unmanaged/user-renamed panes")
    p_stop.add_argument("--json", action="store_true", help="Output JSON")
    p_stop.set_defaults(func=cmd_stop)

    return parser


def main() -> int:
    parser = build_parser()
    args = parser.parse_args()
    try:
        return args.func(args)
    except Exception as exc:
        print(f"Error: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
