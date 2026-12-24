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
import hashlib
import json
import os
import re
import shlex
import shutil
import socket
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
import uuid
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


def _md_inline_code(value: str) -> str:
    """Wrap text in CommonMark inline code, escaping embedded backticks safely."""
    longest_run = max((len(m.group(0)) for m in re.finditer(r"`+", value)), default=0)
    fence = "`" * (longest_run + 1)
    if value.startswith("`") or value.endswith("`") or (longest_run and (value.startswith(" ") or value.endswith(" "))):
        return f"{fence} {value} {fence}"
    return f"{fence}{value}{fence}"


def _md_escape_text(value: str) -> str:
    """Normalize multi-line text for single-line Markdown bullets."""
    return " ".join(value.splitlines()).strip()


def _format_cli_parts(parts: list[str]) -> str:
    return " ".join(shlex.quote(part) for part in parts)


def format_agents_markdown(
    config_path: str,
    config_exists: bool,
    specs: dict[str, dict[str, Any]],
) -> str:
    """Render effective agent routing configuration as clean, terminal-friendly Markdown."""
    enabled_items = [(name, spec) for name, spec in specs.items() if spec.get("enabled")]
    disabled_items = [(name, spec) for name, spec in specs.items() if not spec.get("enabled")]

    config_state = "loaded" if config_exists else "missing; using bundled defaults"
    lines: list[str] = [
        "# Effective Agents",
        "",
        f"- **Config**: {_md_inline_code(config_path)} ({config_state})",
        f"- **Summary**: {len(enabled_items)} enabled, {len(disabled_items)} disabled ({len(specs)} total)",
    ]

    standard_fields = {
        "enabled",
        "prefix",
        "role",
        "avoid",
        "cli",
        "yolo_cli",
        "model_flag",
        "default_model",
    }

    def append_section(title: str, items: list[tuple[str, dict[str, Any]]]) -> None:
        lines.extend(["", f"## {title}"])
        if not items:
            lines.extend(["", "None."])
            return
        for agent, spec in items:
            default_model = spec.get("default_model")
            model_display = _md_inline_code(default_model) if default_model else "default"
            cli_cmd = _format_cli_parts(spec["cli"])
            prefix = _md_escape_text(str(spec["prefix"]))
            lines.extend([
                "",
                f"### {_md_escape_text(agent)} (prefix: {prefix})",
                f"- **Role**: {_md_escape_text(str(spec['role']))}",
                f"- **Avoid**: {_md_escape_text(str(spec['avoid']))}",
                f"- **Command**: {_md_inline_code(cli_cmd)}",
                f"- **Model**: {model_display} (flag: {_md_inline_code(str(spec['model_flag']))})",
            ])
            yolo_cli = spec.get("yolo_cli")
            if yolo_cli:
                lines.append(f"- **YOLO**: {_md_inline_code(_format_cli_parts(yolo_cli))}")
            extra = {k: v for k, v in spec.items() if k not in standard_fields}
            if extra:
                lines.append(f"- **Extra**: {_md_inline_code(json.dumps(extra, ensure_ascii=False))}")

    append_section("Enabled Agents", enabled_items)
    if disabled_items:
        append_section("Disabled Agents", disabled_items)

    return "\n".join(lines)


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
        print(format_agents_markdown(config_path, result["config_exists"], specs))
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


def _normalize_pids(raw: Any) -> list[int]:
    """Normalize a collection of process IDs to a sorted, deduplicated list of ints."""
    if not isinstance(raw, (list, tuple, set)):
        return []
    out: set[int] = set()
    for item in raw:
        if isinstance(item, bool):
            continue
        if isinstance(item, int):
            if item > 0:
                out.add(item)
        elif isinstance(item, str) and item.strip().isdigit():
            val = int(item.strip())
            if val > 0:
                out.add(val)
    return sorted(out)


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
SNAPSHOT_DIR_ENV_VAR = "REX_SUPERAGENT_SNAPSHOTS_DIR"
DEFAULT_SNAPSHOT_DIR = "~/.local/state/rex-superagent/snapshots"
SNAPSHOT_MAX_BYTES = 512 * 1024
THEME_ENV_VAR = "REX_SUPERAGENT_THEME_PATH"
DEFAULT_THEME_PATH = "~/.local/state/rex-superagent/host-theme.json"
TASK_SUMMARY_LIMIT = 240
_HEX_COLOR_RE = re.compile(r"^#[0-9a-fA-F]{6}$")
_PALETTE_ENTRY_RE = re.compile(r"^(\d{1,3})=#?([0-9a-fA-F]{6})$")
_SAFE_BLOCK_FILENAME_RE = re.compile(r"[^a-zA-Z0-9._-]+")
_CODEX_RESUME_RE = re.compile(r"\bcodex\s+resume\s+([0-9a-fA-F-]{36})\b")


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

    resolved_conv = resolve_effective_conv_id(conv_id)
    conversations = data.get("conversations")
    if resolved_conv and isinstance(conversations, dict):
        theme = _sanitize_theme_entry(conversations.get(resolved_conv))
        if theme:
            return theme

    hosts = data.get("hosts")
    if isinstance(hosts, dict):
        host_hint = ""
        if os.environ.get("DSH_SESSION_ID"):
            host_hint = "dsh"
        elif os.environ.get("ANTIGRAVITY_CONVERSATION_ID") or os.environ.get("ANTIGRAVITY_SIDECAR_WEB_PORT"):
            host_hint = "antigravity"
        elif os.environ.get("OPENCODE_SESSION_ID"):
            host_hint = "opencode"
        if host_hint:
            theme = _sanitize_theme_entry(hosts.get(host_hint))
            if not theme and host_hint == "dsh":
                theme = _sanitize_theme_entry(hosts.get("deepseek-harness"))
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


def resolve_snapshot_dir() -> str:
    """Resolve the snapshot storage directory, creating it if missing."""
    raw = os.environ.get(SNAPSHOT_DIR_ENV_VAR)
    if not raw:
        # Keep snapshots alongside a custom registry path when tests override REX_SUPERAGENT_REGISTRY.
        if os.environ.get(REGISTRY_ENV_VAR):
            raw = os.path.join(os.path.dirname(resolve_registry_path()), "snapshots")
        else:
            raw = DEFAULT_SNAPSHOT_DIR
    path = os.path.abspath(os.path.expanduser(raw))
    os.makedirs(path, exist_ok=True)
    return path


def snapshot_path_for_block(block_id: str) -> str:
    safe_name = _SAFE_BLOCK_FILENAME_RE.sub("_", str(block_id or "block")).strip("_") or "block"
    return os.path.join(resolve_snapshot_dir(), f"{safe_name}.json")


def _trim_utf8_tail(text: str, max_bytes: int = SNAPSHOT_MAX_BYTES) -> tuple[str, bool]:
    encoded = text.encode("utf-8")
    if len(encoded) <= max_bytes:
        return text, False
    sliced = encoded[-max_bytes:].decode("utf-8", errors="ignore")
    nl = sliced.find("\n")
    if nl >= 0 and nl < len(sliced) - 1:
        sliced = sliced[nl + 1:]
    return sliced, True


def generate_agent_session_id(agent: str) -> str | None:
    """Pre-allocate a deterministic native session ID for CLIs that accept one at startup."""
    if agent in ("claude-code", "pi"):
        return str(uuid.uuid4())
    if agent == "opencode":
        return f"ses_{uuid.uuid4().hex[:26]}"
    return None


def attach_spawn_session_args(agent: str, cli_parts: list[str], agent_session_id: str | None) -> list[str]:
    """Append native session-binding flags when launching a new subagent."""
    if not agent_session_id:
        return list(cli_parts)
    parts = list(cli_parts)
    if agent == "claude-code" and "--session-id" not in parts and "--resume" not in parts and "-r" not in parts:
        parts.extend(["--session-id", agent_session_id])
    elif agent == "pi" and "--session-id" not in parts and "--session" not in parts:
        parts.extend(["--session-id", agent_session_id])
    elif agent == "opencode" and "-s" not in parts and "--session" not in parts:
        parts.extend(["-s", agent_session_id])
    return parts


def build_resume_cli_parts(
    agent: str,
    spec: dict[str, Any],
    *,
    agent_session_id: str | None = None,
    resume_command: list[str] | None = None,
    model: str | None = None,
    yolo: bool = False,
) -> list[str]:
    """Construct the shell argv to resume a closed subagent session."""
    if resume_command and all(isinstance(p, str) and p for p in resume_command):
        return list(resume_command)

    if yolo and spec.get("yolo_cli"):
        base = list(spec["yolo_cli"])
    else:
        base = list(spec["cli"])
    eff_model = model if model not in (None, "", "default") else spec.get("default_model")
    if eff_model and spec.get("model_flag"):
        base.extend([spec["model_flag"], eff_model])

    if not agent_session_id:
        return base

    if agent == "claude-code":
        return [*base, "--resume", agent_session_id]
    if agent == "opencode":
        return [*base, "-s", agent_session_id]
    if agent == "pi":
        return [*base, "--session-id", agent_session_id]
    if agent == "codex":
        # `codex resume` is a subcommand that accepts sandbox/approval/model flags plus SESSION_ID.
        return [base[0], "resume", *base[1:], agent_session_id]
    if agent == "deepseek-harness":
        return [*base, "--resume", agent_session_id]
    if agent == "antigravity":
        return [*base, "--conversation", agent_session_id]
    return base


def _detect_codex_thread_id(
    cwd: str | None,
    created_at_ms: int | None,
    *,
    task_summary: str = "",
) -> str | None:
    """Best-effort locate the Codex thread UUID from ~/.codex/state_5.sqlite."""
    db_path = os.path.expanduser("~/.codex/state_5.sqlite")
    if not os.path.isfile(db_path):
        return None
    target_cwd = normalize_path(cwd)
    since_sec = int((created_at_ms or 0) / 1000) - 15 if created_at_ms else 0
    con = None
    try:
        con = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True, timeout=1.0)
        cur = con.cursor()
        rows = cur.execute(
            "SELECT id, cwd, created_at, updated_at, title, first_user_message "
            "FROM threads WHERE created_at >= ? ORDER BY updated_at DESC LIMIT 30",
            (since_sec,),
        ).fetchall()
    except sqlite3.Error:
        return None
    finally:
        if con is not None:
            with contextlib.suppress(Exception):
                con.close()

    candidates: list[tuple[int, int, str]] = []
    norm_summary = re.sub(r"\s+", " ", task_summary or "").strip().lower()[:80]
    for tid, row_cwd, row_created, row_updated, row_title, row_first in rows:
        if not tid:
            continue
        if target_cwd and normalize_path(row_cwd) != target_cwd:
            continue
        score = 0
        if norm_summary:
            haystack = re.sub(r"\s+", " ", f"{row_title or ''} {row_first or ''}").strip().lower()
            if norm_summary[:32] and norm_summary[:32] in haystack:
                score += 10
        if created_at_ms and row_created:
            delta = abs(int(row_created) - int(created_at_ms / 1000))
            if delta <= 120:
                score += 5
            elif delta <= 600:
                score += 2
        candidates.append((score, int(row_updated or 0), str(tid)))
    if not candidates:
        return None
    candidates.sort(key=lambda item: (item[0], item[1]), reverse=True)
    return candidates[0][2]


def _extract_native_resume_info(
    block_id: str,
    *,
    session_id: str | None,
    agent_type: str | None,
    cwd: str | None,
    record: dict[str, Any] | None = None,
) -> tuple[str | None, list[str] | None, str]:
    """Discover native CLI resume session ID/command before closing a block.

    Returns (agent_session_id, resume_command, source).
    """
    rec = record or {}
    scope = ["-s", session_id] if session_id else []

    # 1. Rex native OSC 7577 program_resume_records (e.g. Claude Code emits this natively)
    try:
        resume_data = run_rex_json(["block", "call", *scope, "-b", block_id, "program_resume_records"])
        records = resume_data.get("records") if isinstance(resume_data, dict) else None
        if isinstance(records, list) and records:
            chosen = next((r for r in records if isinstance(r, dict) and r.get("chosen")), records[0])
            cmd = chosen.get("command") if isinstance(chosen, dict) else None
            if isinstance(cmd, list) and cmd and all(isinstance(p, str) and p for p in cmd):
                extracted_id = rec.get("agent_session_id")
                for idx, part in enumerate(cmd):
                    if part in ("--resume", "-r", "--session-id", "--session", "-s", "--conversation") and idx + 1 < len(cmd):
                        extracted_id = cmd[idx + 1]
                        break
                return (str(extracted_id) if extracted_id else None), list(cmd), "rex_osc7577"
    except RuntimeError:
        pass

    # 2. Pre-allocated native session ID saved at spawn time (Claude Code, OpenCode, Pi)
    stored_sid = rec.get("agent_session_id")
    if isinstance(stored_sid, str) and stored_sid.strip():
        return stored_sid.strip(), None, "spawn_session_id"

    # 3. Codex thread lookup from ~/.codex/state_5.sqlite
    if agent_type == "codex":
        tid = _detect_codex_thread_id(
            cwd or rec.get("cwd"),
            rec.get("created_at"),
            task_summary=str(rec.get("task_summary") or ""),
        )
        if tid:
            return tid, None, "codex_sqlite"

    return None, None, "fresh_fallback"


def capture_block_snapshot(
    block_id: str,
    *,
    details: dict[str, Any],
    record: dict[str, Any] | None = None,
) -> dict[str, Any] | None:
    """Capture terminal VT/text + native resume metadata and persist a snapshot file before closing."""
    session_id = details.get("session_id") or (record or {}).get("session_id")
    scope = ["-s", session_id] if session_id else []
    agent_type = details.get("agent_type") or (record or {}).get("agent_type") or ""
    cwd = details.get("cwd") or (record or {}).get("cwd") or ""

    cols, rows = 120, 36
    try:
        size_info = run_rex_json(["block", "call", *scope, "-b", block_id, "size"])
        if isinstance(size_info.get("columns"), int) and size_info["columns"] > 0:
            cols = size_info["columns"]
        if isinstance(size_info.get("rows"), int) and size_info["rows"] > 0:
            rows = size_info["rows"]
    except RuntimeError:
        pass

    raw_vt = ""
    try:
        formatted = run_rex_json([
            "block", "call", *scope, "-b", block_id, "format",
            json.dumps({
                "format": "vt",
                "trim": False,
                "extra_cursor": True,
                "extra_modes": True,
                "extra_scrolling_region": True,
                "extra_style": True,
                "extra_palette": True,
            }),
        ])
        if isinstance(formatted.get("content"), str):
            raw_vt = formatted["content"]
    except RuntimeError:
        pass
    if not raw_vt:
        try:
            raw_vt = run_rex(["capture", *scope, "-b", block_id, "--format=vt", "--trim"]).stdout
        except RuntimeError:
            raw_vt = ""

    raw_text = ""
    try:
        raw_text = run_rex(["capture", *scope, "-b", block_id, "--trim"]).stdout
    except RuntimeError:
        raw_text = ""

    vt_trimmed, vt_truncated = _trim_utf8_tail(raw_vt.rstrip("\r\n")) if raw_vt else ("", False)
    text_trimmed, _ = _trim_utf8_tail(raw_text.rstrip("\r\n"), max_bytes=128 * 1024) if raw_text else ("", False)

    agent_sid, resume_cmd, resume_source = _extract_native_resume_info(
        block_id,
        session_id=session_id,
        agent_type=agent_type,
        cwd=cwd,
        record=record,
    )

    # Check if Codex printed a resume hint in its terminal capture (e.g. after /quit)
    if agent_type == "codex" and not agent_sid and text_trimmed:
        m = _CODEX_RESUME_RE.search(text_trimmed)
        if m:
            agent_sid = m.group(1)
            resume_source = "codex_capture"

    rec = record or {}
    specs = load_agent_specs()
    spec = specs.get(agent_type)
    resolved_resume_cmd = (
        build_resume_cli_parts(
            agent_type,
            spec,
            agent_session_id=agent_sid,
            resume_command=resume_cmd,
            model=rec.get("model"),
            yolo=bool(rec.get("yolo")),
        )
        if spec
        else (resume_cmd or [])
    )

    now_ms = int(time.time() * 1000)
    snap_path = snapshot_path_for_block(block_id)
    snapshot_payload: dict[str, Any] = {
        "version": 1,
        "block_id": block_id,
        "session_id": session_id or "",
        "window_id": details.get("window_id") or rec.get("window_id") or "",
        "placement": rec.get("placement") or ("placed" if details.get("window_id") else "detached"),
        "label": details.get("block_label") or rec.get("label") or "",
        "topic": rec.get("topic") or "",
        "agent_type": agent_type,
        "cwd": cwd,
        "model": rec.get("model") or "default",
        "yolo": bool(rec.get("yolo", False)),
        "conversation_id": rec.get("conversation_id") or "",
        "task_summary": rec.get("task_summary") or "",
        "done_file": rec.get("done_file") or None,
        "created_at": rec.get("created_at") or None,
        "agent_session_id": agent_sid,
        "resume_command": resolved_resume_cmd,
        "resume_mode": "native" if (agent_sid or resume_cmd) else "fresh",
        "resume_source": resume_source,
        "captured_at": now_ms,
        "terminal": {
            "cols": cols,
            "rows": rows,
            "vt": vt_trimmed,
            "text": text_trimmed,
            "line_count": len(vt_trimmed.splitlines()) if vt_trimmed else 0,
            "truncated": vt_truncated,
        },
    }

    directory = os.path.dirname(snap_path) or "."
    os.makedirs(directory, exist_ok=True)
    fd, tmp_path = tempfile.mkstemp(prefix=".snap-", suffix=".tmp", dir=directory)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(snapshot_payload, f, ensure_ascii=False)
            f.write("\n")
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp_path, snap_path)
    except BaseException:
        with contextlib.suppress(OSError):
            os.unlink(tmp_path)
        raise

    return {
        "snapshot_file": snap_path,
        "snapshot_at": now_ms,
        "agent_session_id": agent_sid,
        "resume_command": resolved_resume_cmd,
        "resume_mode": snapshot_payload["resume_mode"],
        "resume_source": resume_source,
    }


def load_snapshot_file(path: str | None) -> dict[str, Any] | None:
    if not path or not isinstance(path, str):
        return None
    expanded = os.path.abspath(os.path.expanduser(path))
    try:
        with open(expanded, "r", encoding="utf-8") as f:
            data = json.load(f)
    except (OSError, ValueError):
        return None
    return data if isinstance(data, dict) else None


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


CONV_ID_ENV_VARS = (
    "REX_SUPERAGENT_CONVERSATION_ID",
    "DSH_SESSION_ID",
    "ANTIGRAVITY_CONVERSATION_ID",
    "OPENCODE_SESSION_ID",
    "BOTMUX_SESSION_ID",
    "BOTMUX_CONVERSATION_ID",
    "CLAUDE_SESSION_ID",
    "CODEX_THREAD_ID",
)


def resolve_effective_conv_id(explicit_conv_id: str | None = None) -> str:
    """Resolve conversation ID by priority: explicit > REX_SUPERAGENT_CONVERSATION_ID > host envs."""
    if explicit_conv_id is not None and explicit_conv_id.strip():
        return explicit_conv_id.strip()
    for env_name in CONV_ID_ENV_VARS:
        val = (os.environ.get(env_name) or "").strip()
        if val:
            return val
    return ""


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
    yolo: bool | None = None,
    conv_id: str | None = None,
    task_text: str | None = None,
    done_file: str | None = None,
    clear_done_file: bool = False,
    status_hint: str | None = None,
    closed: bool = False,
    agent_session_id: str | None = None,
    snapshot_file: str | None = None,
    snapshot_at: int | None = None,
    resume_command: list[str] | None = None,
    resume_mode: str | None = None,
    restored_from: str | None = None,
    restored_to: str | None = None,
    restored_at: int | None = None,
    baseline_child_pids: list[int] | None = None,
    conv_id_override: str | None = None,
    use_env_conv: bool = True,
    created_at_override: int | None = None,
    updated_at_override: int | None = None,
    preserve_updated_at: bool = False,
) -> dict[str, Any]:
    """Insert or update one block entry in the conversation registry.

    Identity fields are only overwritten when a value is supplied, so partial
    events (e.g. `approve` without cwd) never erase earlier spawn metadata.
    """
    if not block_id:
        raise ValueError("block_id is required")
    if last_action not in ("spawn", "send", "watch", "await", "notify", "approve", "interrupt", "close", "restore"):
        raise ValueError(f"Unsupported last_action: {last_action}")

    with _registry_lock():
        registry = _load_registry()
        blocks = registry["blocks"]
        previous = blocks.get(block_id)
        record: dict[str, Any] = dict(previous) if isinstance(previous, dict) else {}

        now_ms = int(time.time() * 1000)
        env_conv = resolve_effective_conv_id()
        if conv_id_override is not None:
            resolved_conv = conv_id_override.strip()
        else:
            existing_conv = str(record.get("conversation_id") or "").strip()
            resolved_conv = (conv_id or "").strip() or existing_conv or (env_conv if use_env_conv else "")
        if done_file:
            resolved_done = done_file
        elif clear_done_file:
            resolved_done = ""
        else:
            resolved_done = str(record.get("done_file") or "")
        resolved_created = (
            created_at_override
            if created_at_override is not None
            else (record.get("created_at") or now_ms)
        )
        if updated_at_override is not None:
            resolved_updated = updated_at_override
        elif preserve_updated_at and record.get("updated_at"):
            resolved_updated = record["updated_at"]
        else:
            resolved_updated = now_ms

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
            "yolo": yolo,
            "conversation_id": resolved_conv,
            "last_action": last_action,
            "created_at": resolved_created,
            "updated_at": resolved_updated,
            "closed": True if closed else bool(record.get("closed", False)),
            "agent_session_id": agent_session_id,
            "snapshot_file": snapshot_file,
            "snapshot_at": snapshot_at,
            "resume_command": resume_command,
            "resume_mode": resume_mode,
            "restored_from": restored_from,
            "restored_to": restored_to,
            "restored_at": restored_at,
            "baseline_child_pids": _normalize_pids(baseline_child_pids) if baseline_child_pids is not None else None,
        }
        for key, value in updates.items():
            if value is None:
                continue
            record[key] = value

        if resolved_done:
            record["done_file"] = resolved_done
        elif clear_done_file or "done_file" not in record:
            record.pop("done_file", None)

        prev_gen = int(record.get("task_generation") or 0)
        if last_action == "send" or (last_action == "spawn" and (task_text is not None or done_file is not None)):
            record["task_generation"] = prev_gen + 1
        elif "task_generation" not in record:
            record["task_generation"] = prev_gen

        prev_approval_epoch = int(record.get("approval_epoch") or 0)
        if last_action == "approve":
            record["approval_epoch"] = prev_approval_epoch + 1
        elif "approval_epoch" not in record:
            record["approval_epoch"] = prev_approval_epoch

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


def find_session_by_cwd(target_cwd: str, *, raise_on_error: bool = False) -> dict[str, Any] | None:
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
        if raise_on_error:
            raise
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

    try:
        matched = find_session_by_cwd(target_cwd, raise_on_error=True) if prefer_cwd_match else None
        if not matched:
            current_sid = get_current_rex_session_id()
            if current_sid:
                return {"session_id": current_sid, "source": "current", "created": False, "rex_available": True}
            if not prefer_cwd_match:
                matched = find_session_by_cwd(target_cwd, raise_on_error=True)
    except RuntimeError as exc:
        if create_if_missing:
            raise
        return {
            "session_id": None,
            "source": "none",
            "created": False,
            "cwd": target_cwd,
            "rex_available": False,
            "rex_error": str(exc),
        }

    if matched:
        return {
            "session_id": matched["session_id"],
            "label": matched["label"],
            "source": "cwd_match",
            "match": matched.get("match"),
            "created": False,
            "cwd": target_cwd,
            "rex_available": True,
        }

    if not create_if_missing:
        return {
            "session_id": None,
            "source": "none",
            "created": False,
            "cwd": target_cwd,
            "rex_available": True,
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
        rex_available = session_info.get("rex_available") is not False
        rex_error = str(session_info.get("rex_error") or "Rex is unavailable")
        if not args.json:
            if not rex_available:
                raise RuntimeError(f"Failed to query Rex sessions: {rex_error}")
            print(
                f"No active Rex session or pwd-matched session found for {session_info.get('cwd')} "
                "(spawn will create one automatically)."
            )
            return 0
        payload: dict[str, Any] = {
            "session_id": None,
            "session_source": "none",
            "rex_available": rex_available,
            "cwd": session_info.get("cwd"),
            "subagents": [],
        }
        payload["spawn_will_create_session" if rex_available else "rex_error"] = True if rex_available else rex_error
        print(json.dumps(payload, ensure_ascii=False, indent=2))
        return 0 if rex_available else 1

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
                    "rex_available": True,
                    "subagents": subagents,
                    "orchestration": build_orchestration_summary(None),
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


def attach_completion_contract(
    task_text: str,
    done_file: str | None,
    *,
    block_id: str | None = None,
) -> str:
    """Append an explicit completion sentinel and best-effort notify callback contract."""
    if not done_file:
        return task_text
    notify_step = ""
    if block_id:
        ctl_script = os.path.abspath(__file__)
        notify_step = (
            "\n2. Then best-effort trigger fast callback (ignore if sandbox blocks outside-workspace paths): "
            f"python3 {shlex_quote(ctl_script)} notify --block {shlex_quote(block_id)} "
            f"--event done --file {shlex_quote(done_file)}"
        )
        step_prefix = "1. "
    else:
        step_prefix = ""
    return (
        f"{task_text.rstrip()}\n\n"
        "[Completion Contract]\n"
        "Only after ALL work (including any async/background tasks, subagents, builds, or tests) "
        "has completely finished:\n"
        f"{step_prefix}Write a brief JSON or text summary to: {done_file}{notify_step}\n"
        "Do NOT create this file or trigger the callback while any background task is still running."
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
    agent_session_id = generate_agent_session_id(agent)
    cli_parts = attach_spawn_session_args(agent, cli_parts, agent_session_id)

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
    if agent_session_id:
        result["agent_session_id"] = agent_session_id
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
        yolo=bool(args.yolo),
        conv_id=getattr(args, "conv_id", None),
        task_text=task_text,
        done_file=done_file,
        status_hint="spawned",
        agent_session_id=agent_session_id,
    )

    if args.wait_ready or final_prompt:
        deadline = time.monotonic() + args.ready_timeout
        ready = False
        consecutive_idle = 0
        consecutive_approval = 0
        last_status = "unknown"
        ready_child_pids: list[int] | None = None
        while time.monotonic() < deadline:
            try:
                details = get_block_details(block_id, session_id=session_id, capture_lines=15)
                last_status = details["status"]
                if details["agent_type"] == agent and last_status == "idle":
                    consecutive_idle += 1
                    consecutive_approval = 0
                    if consecutive_idle >= 2:
                        ready = True
                        ready_child_pids = _normalize_pids(details.get("child_pids"))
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
                    f"inspect with `inspect {block_id}`, approve with `approve {block_id} --await`, then run `send {block_id}`."
                )
            raise RuntimeError(
                f"Spawned {agent} ({block_id}) did not become ready (status={last_status}) within {args.ready_timeout}s; "
                f"inspect with `inspect {block_id}` or close with `stop {block_id} --close`."
            )

        if ready_child_pids is not None:
            record_block_event_safe(
                block_id,
                last_action="spawn",
                baseline_child_pids=ready_child_pids,
                preserve_updated_at=True,
            )

        if task_text:
            dispatched_prompt = attach_completion_contract(task_text, done_file, block_id=block_id)
            handoff = send_prompt_to_block(
                block_id, dispatched_prompt, workspace=cwd, session_id=session_id
            )
            result["task_sent"] = True
            if handoff:
                result["task_file"] = handoff
            if args.wait:
                time.sleep(1.5)
                result["final_state"] = wait_for_idle(
                    block_id, agent, timeout=args.timeout, lines=args.lines, session_id=session_id
                )

    scope_id = normalize_scope_id(getattr(args, "conv_id", None))
    if result.get("task_sent") or done_file:
        ensure_watcher_daemon_if_active(
            scope_id,
            stall_timeout=getattr(args, "stall_timeout", DEFAULT_STALL_TIMEOUT),
            idle_timeout=getattr(args, "idle_timeout", DEFAULT_IDLE_TIMEOUT),
            callback_cmd=getattr(args, "callback_cmd", None),
        )

    if getattr(args, "await_after", False) and (result.get("task_sent") or done_file):
        await_res = _await_via_daemon_or_local(
            scope_id,
            block_ids=[block_id],
            timeout=getattr(args, "await_timeout", 0.0),
            stall_timeout=getattr(args, "stall_timeout", DEFAULT_STALL_TIMEOUT),
            idle_timeout=getattr(args, "idle_timeout", DEFAULT_IDLE_TIMEOUT),
            lines=args.lines,
            auto_ack=True,
            use_daemon=not getattr(args, "no_daemon", False),
            callback_cmd=getattr(args, "callback_cmd", None),
        )
        result["await_status"] = await_res.get("status")
        result["events"] = await_res.get("events") or []
        result["still_running"] = await_res.get("still_running") or []
        result["orchestration"] = await_res.get("orchestration")
        if args.json:
            print(json.dumps(result, ensure_ascii=False, indent=2))
        else:
            print(f"Spawned {agent} in block {block_id} -> await={result['await_status']} events={len(result['events'])}")
        return 2 if await_res.get("status") == "timeout" else 0

    if result.get("task_sent") or done_file:
        result["orchestration"] = build_orchestration_summary(getattr(args, "conv_id", None))

    if args.json:
        print(json.dumps(result, ensure_ascii=False, indent=2))
    else:
        print(f"Spawned {agent} in block {block_id} (tab={label!r}, model={result['model']})")
    return 0


def shlex_quote(value: str) -> str:
    """Quote a shell argument safely."""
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
    final_prompt = attach_completion_contract(task_text, done_file, block_id=args.block_id)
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
        clear_done_file=True,
        status_hint=details.get("status"),
        baseline_child_pids=_normalize_pids(details.get("child_pids")) if details.get("status") == "idle" else None,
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

    scope_id = normalize_scope_id(getattr(args, "conv_id", None))
    if not getattr(args, "conv_id", None):
        reg_rec = (_load_registry().get("blocks") or {}).get(args.block_id)
        if isinstance(reg_rec, dict) and str(reg_rec.get("conversation_id") or "").strip():
            scope_id = str(reg_rec["conversation_id"]).strip()

    ensure_watcher_daemon_if_active(
        scope_id,
        stall_timeout=getattr(args, "stall_timeout", DEFAULT_STALL_TIMEOUT),
        idle_timeout=getattr(args, "idle_timeout", DEFAULT_IDLE_TIMEOUT),
        callback_cmd=getattr(args, "callback_cmd", None),
    )

    if getattr(args, "await_after", False):
        await_res = _await_via_daemon_or_local(
            scope_id,
            timeout=getattr(args, "await_timeout", 0.0),
            stall_timeout=getattr(args, "stall_timeout", DEFAULT_STALL_TIMEOUT),
            idle_timeout=getattr(args, "idle_timeout", DEFAULT_IDLE_TIMEOUT),
            lines=args.lines,
            auto_ack=True,
            use_daemon=not getattr(args, "no_daemon", False),
            callback_cmd=getattr(args, "callback_cmd", None),
        )
        out["await_status"] = await_res.get("status")
        out["events"] = await_res.get("events") or []
        out["still_running"] = await_res.get("still_running") or []
        out["orchestration"] = await_res.get("orchestration")
        if args.json:
            print(json.dumps(out, ensure_ascii=False, indent=2))
        else:
            print(f"Sent task to {agent} ({args.block_id}) -> await={out['await_status']} events={len(out['events'])}")
        return 2 if await_res.get("status") == "timeout" else 0

    out["orchestration"] = build_orchestration_summary(None if scope_id == "_default" else scope_id)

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


EVENTS_VERSION = 1
MAX_EVENT_HISTORY = 50
DEFAULT_STALL_TIMEOUT = 900.0
DEFAULT_IDLE_TIMEOUT = 180.0
DEFAULT_DAEMON_IDLE_TTL = 120.0
DEFAULT_POLL_INTERVAL = 2.0
DEFAULT_DEBOUNCE = 6.0
CALLBACK_CMD_ENV_VAR = "REX_SUPERAGENT_CALLBACK_CMD"
NO_DAEMON_ENV_VAR = "REX_SUPERAGENT_NO_DAEMON"
TERMINAL_EVENT_TYPES = ("completed", "exited")


def resolve_state_dir() -> str:
    """Resolve the persistent state root directory (isolated alongside REX_SUPERAGENT_REGISTRY)."""
    return os.path.dirname(resolve_registry_path()) or "."


def normalize_scope_id(conv_id: str | None = None) -> str:
    """Normalize conversation ID to a non-empty internal scope key."""
    resolved = resolve_effective_conv_id(conv_id)
    return resolved or "_default"


def resolve_watcher_paths(scope_id: str | None = None) -> dict[str, str]:
    """Resolve per-conversation watcher daemon and event queue paths."""
    normalized = normalize_scope_id(scope_id) if scope_id is None else ((scope_id or "").strip() or "_default")
    state_dir = resolve_state_dir()
    watchers_dir = os.path.join(state_dir, "watchers")
    os.makedirs(watchers_dir, exist_ok=True)
    scope_hash = hashlib.sha1(f"{state_dir}::{normalized}".encode("utf-8")).hexdigest()[:16]
    sock_path = os.path.join(watchers_dir, f"w_{scope_hash}.sock")
    if len(sock_path.encode("utf-8")) >= 96:
        tmp_base = "/tmp" if os.path.isdir("/tmp") else tempfile.gettempdir()
        sock_path = os.path.join(tmp_base, f"rex-sa-{scope_hash}.sock")
    return {
        "scope_id": normalized,
        "hash": scope_hash,
        "watchers_dir": watchers_dir,
        "events_path": os.path.join(watchers_dir, f"{scope_hash}.events.json"),
        "lock_path": os.path.join(watchers_dir, f"{scope_hash}.lock"),
        "events_lock_path": os.path.join(watchers_dir, f"{scope_hash}.events.lock"),
        "pid_path": os.path.join(watchers_dir, f"{scope_hash}.pid"),
        "log_path": os.path.join(watchers_dir, f"{scope_hash}.log"),
        "socket_path": sock_path,
    }


def _empty_events_state(scope_id: str) -> dict[str, Any]:
    return {
        "version": EVENTS_VERSION,
        "scope_id": scope_id,
        "next_seq": 1,
        "ack_seq": 0,
        "events": [],
        "blocks": {},
    }


@contextlib.contextmanager
def _events_lock(scope_id: str) -> Any:
    """Exclusive file lock protecting per-conversation event queue read-modify-write."""
    try:
        import fcntl
    except ImportError:  # pragma: no cover - non-POSIX fallback
        yield
        return

    paths = resolve_watcher_paths(scope_id)
    handle = None
    try:
        handle = open(paths["events_lock_path"], "a+", encoding="utf-8")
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


def _load_events_state(scope_id: str) -> dict[str, Any]:
    paths = resolve_watcher_paths(scope_id)
    try:
        with open(paths["events_path"], "r", encoding="utf-8") as f:
            data = json.load(f)
    except (OSError, ValueError):
        return _empty_events_state(scope_id)
    if not isinstance(data, dict):
        return _empty_events_state(scope_id)
    events = data.get("events")
    blocks = data.get("blocks")
    return {
        "version": EVENTS_VERSION,
        "scope_id": str(data.get("scope_id") or scope_id),
        "next_seq": max(1, int(data.get("next_seq") or 1)),
        "ack_seq": max(0, int(data.get("ack_seq") or 0)),
        "events": list(events) if isinstance(events, list) else [],
        "blocks": dict(blocks) if isinstance(blocks, dict) else {},
    }


def _save_events_state(scope_id: str, state: dict[str, Any]) -> str:
    paths = resolve_watcher_paths(scope_id)
    events = list(state.get("events") or [])
    ack_seq = int(state.get("ack_seq") or 0)
    if len(events) > MAX_EVENT_HISTORY:
        unacked = [ev for ev in events if int(ev.get("seq") or 0) > ack_seq]
        acked = [ev for ev in events if int(ev.get("seq") or 0) <= ack_seq]
        keep_acked = max(0, MAX_EVENT_HISTORY - len(unacked))
        events = (acked[-keep_acked:] if keep_acked else []) + unacked
        state["events"] = events
    directory = os.path.dirname(paths["events_path"]) or "."
    fd, tmp_path = tempfile.mkstemp(prefix=".events-", suffix=".tmp", dir=directory)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(state, f, ensure_ascii=False, indent=2)
            f.write("\n")
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp_path, paths["events_path"])
    except BaseException:
        with contextlib.suppress(OSError):
            os.unlink(tmp_path)
        raise
    return paths["events_path"]


def _is_pid_alive(pid: int | None) -> bool:
    if not pid or pid <= 0:
        return False
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    except OSError:
        return False


def _read_pid_info(pid_path: str) -> dict[str, Any] | None:
    try:
        with open(pid_path, "r", encoding="utf-8") as f:
            data = json.load(f)
    except (OSError, ValueError):
        return None
    return data if isinstance(data, dict) else None


def _write_pid_info(pid_path: str, payload: dict[str, Any]) -> None:
    directory = os.path.dirname(pid_path) or "."
    fd, tmp_path = tempfile.mkstemp(prefix=".pid-", suffix=".tmp", dir=directory)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(payload, f, ensure_ascii=False)
            f.write("\n")
        os.replace(tmp_path, pid_path)
    except BaseException:
        with contextlib.suppress(OSError):
            os.unlink(tmp_path)
        raise


def _daemon_disabled() -> bool:
    raw = (os.environ.get(NO_DAEMON_ENV_VAR) or "").strip().lower()
    return raw in ("1", "true", "yes", "on")


def _unix_rpc(sock_path: str, payload: dict[str, Any], *, timeout: float | None = 5.0) -> dict[str, Any]:
    """Send a single-line JSON request over AF_UNIX and return the parsed response."""
    client = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    try:
        client.settimeout(timeout)
        client.connect(sock_path)
        wire = (json.dumps(payload, ensure_ascii=False) + "\n").encode("utf-8")
        client.sendall(wire)
        chunks: list[bytes] = []
        while True:
            data = client.recv(65536)
            if not data:
                break
            chunks.append(data)
            if b"\n" in data:
                break
        raw = b"".join(chunks).decode("utf-8", errors="replace").strip()
        if not raw:
            raise RuntimeError("Empty response from watcher daemon")
        first_line = raw.splitlines()[0]
        parsed = json.loads(first_line)
        if not isinstance(parsed, dict):
            raise RuntimeError("Invalid watcher daemon response")
        return parsed
    finally:
        client.close()


def ping_watcher_daemon(scope_id: str) -> dict[str, Any] | None:
    """Return daemon ping info if the per-conversation watcher daemon is alive."""
    paths = resolve_watcher_paths(scope_id)
    if not os.path.exists(paths["socket_path"]):
        return None
    try:
        resp = _unix_rpc(paths["socket_path"], {"op": "ping"}, timeout=1.5)
        if resp.get("ok"):
            return resp
    except (OSError, ValueError, RuntimeError):
        pass
    return None


def _dispatch_callback_cmd(callback_cmd: str | None, event_record: dict[str, Any]) -> None:
    """Execute user-configured external callback command asynchronously without blocking the loop."""
    cmd = (callback_cmd or os.environ.get(CALLBACK_CMD_ENV_VAR) or "").strip()
    if not cmd:
        return
    env = dict(os.environ)
    env["REX_SUPERAGENT_EVENT_JSON"] = json.dumps(event_record, ensure_ascii=False)
    env["REX_SUPERAGENT_EVENT_SEQ"] = str(event_record.get("seq") or "")
    env["REX_SUPERAGENT_EVENT_TYPE"] = str(event_record.get("event") or "")
    env["REX_SUPERAGENT_BLOCK_ID"] = str(event_record.get("block_id") or "")
    env["REX_SUPERAGENT_SCOPE_ID"] = str(event_record.get("scope_id") or "")

    def _run() -> None:
        try:
            proc = subprocess.Popen(
                cmd,
                shell=True,
                stdin=subprocess.PIPE,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                env=env,
                start_new_session=True,
            )
            if proc.stdin is not None:
                try:
                    proc.stdin.write((env["REX_SUPERAGENT_EVENT_JSON"] + "\n").encode("utf-8"))
                except OSError:
                    pass
                with contextlib.suppress(OSError):
                    proc.stdin.close()
            proc.wait(timeout=30)
        except Exception:  # noqa: BLE001 - best-effort user callback hook
            pass

    threading.Thread(target=_run, daemon=True).start()


def _record_matches_scope(rec: dict[str, Any], scope_id: str) -> bool:
    rec_conv = str(rec.get("conversation_id") or "").strip()
    if scope_id == "_default":
        return rec_conv == ""
    return rec_conv == scope_id


def _is_record_task_active(rec: dict[str, Any], block_tracker: dict[str, Any]) -> bool:
    """Determine whether a registry block still has an uncompleted task to monitor."""
    if rec.get("closed"):
        return False
    gen = int(rec.get("task_generation") or 0)
    has_done_file = bool(rec.get("done_file"))
    if gen <= 0 and not has_done_file:
        return False
    emitted = set(block_tracker.get("emitted_keys") or [])
    for ev_type in TERMINAL_EVENT_TYPES:
        if f"gen:{gen}:{ev_type}" in emitted:
            return False
    return True


def _append_event_locked(
    state: dict[str, Any],
    *,
    scope_id: str,
    block_id: str,
    dedup_key: str | None,
    event_type: str,
    reason: str,
    rec: dict[str, Any],
    done_file: str | None = None,
    done_payload: Any = None,
    block_state: dict[str, Any] | None = None,
    message: str | None = None,
) -> dict[str, Any] | None:
    blocks_map = state.setdefault("blocks", {})
    tracker = blocks_map.setdefault(block_id, {})
    emitted = list(tracker.get("emitted_keys") or [])
    if dedup_key and dedup_key in emitted:
        return None
    if dedup_key:
        emitted.append(dedup_key)
        tracker["emitted_keys"] = emitted[-32:]

    seq = int(state.get("next_seq") or 1)
    state["next_seq"] = seq + 1
    ev: dict[str, Any] = {
        "seq": seq,
        "timestamp_ms": int(time.time() * 1000),
        "scope_id": scope_id,
        "block_id": block_id,
        "session_id": rec.get("session_id") or (block_state or {}).get("session_id"),
        "agent_type": rec.get("agent_type") or (block_state or {}).get("agent_type"),
        "topic": rec.get("topic") or "",
        "label": rec.get("label") or (block_state or {}).get("block_label") or "",
        "task_generation": int(rec.get("task_generation") or 0),
        "event": event_type,
        "reason": reason,
        "completed": event_type == "completed",
    }
    if done_file:
        ev["done_file"] = done_file
    if done_payload is not None:
        ev["done_payload"] = done_payload
    if block_state is not None:
        ev["block_state"] = block_state
    if message:
        ev["message"] = message
    state.setdefault("events", []).append(ev)
    return ev


def _advance_contiguous_ack_seq(events: list[dict[str, Any]], current_ack: int) -> int:
    """Advance ack_seq across a contiguous prefix of already-acked events."""
    target = current_ack
    for ev in sorted(events, key=lambda item: int(item.get("seq") or 0)):
        ev_seq = int(ev.get("seq") or 0)
        if ev_seq <= target:
            continue
        if ev.get("acked"):
            target = ev_seq
        else:
            break
    return target


def ack_events(
    scope_id: str,
    *,
    up_to_seq: int | None = None,
    block_id: str | None = None,
    seqs: list[int] | None = None,
) -> dict[str, Any]:
    """Advance ack state in the persistent event queue.

    When `seqs` is supplied, only those exact event sequence numbers are marked
    acked and `ack_seq` only advances across a contiguous acked prefix, so
    filtered waiters never swallow unrelated blocks' events in a shared scope.
    """
    with _events_lock(scope_id):
        state = _load_events_state(scope_id)
        events = state.get("events") or []
        prev_ack = int(state.get("ack_seq") or 0)
        target_seq = prev_ack
        if seqs is not None:
            seq_set = {int(s) for s in seqs if int(s) > 0}
            if seq_set:
                for ev in events:
                    if int(ev.get("seq") or 0) in seq_set:
                        ev["acked"] = True
                target_seq = _advance_contiguous_ack_seq(events, target_seq)
        elif up_to_seq is not None:
            target_seq = max(prev_ack, int(up_to_seq))
        elif block_id:
            matching = [int(ev.get("seq") or 0) for ev in events if ev.get("block_id") == block_id]
            if matching:
                for ev in events:
                    if ev.get("block_id") == block_id:
                        ev["acked"] = True
                target_seq = _advance_contiguous_ack_seq(events, target_seq)
        else:
            if events:
                target_seq = max(prev_ack, max(int(ev.get("seq") or 0) for ev in events))
        state["ack_seq"] = target_seq
        _save_events_state(scope_id, state)
        remaining = [
            ev for ev in events
            if int(ev.get("seq") or 0) > target_seq and not ev.get("acked")
        ]
        return {
            "scope_id": scope_id,
            "previous_ack_seq": prev_ack,
            "ack_seq": target_seq,
            "unacked_count": len(remaining),
        }


def get_unacked_events(
    scope_id: str,
    *,
    block_ids: list[str] | None = None,
    limit: int | None = None,
) -> tuple[list[dict[str, Any]], int, int]:
    """Return (unacked_events, ack_seq, next_seq) for scope_id."""
    with _events_lock(scope_id):
        state = _load_events_state(scope_id)
        ack_seq = int(state.get("ack_seq") or 0)
        next_seq = int(state.get("next_seq") or 1)
        out = [
            ev for ev in (state.get("events") or [])
            if int(ev.get("seq") or 0) > ack_seq and not ev.get("acked")
        ]
        if block_ids:
            allowed = set(block_ids)
            out = [ev for ev in out if ev.get("block_id") in allowed]
        if limit is not None and limit > 0:
            out = out[-limit:]
        return out, ack_seq, next_seq


def _resolve_notify_event(
    event_kind: str,
    rec: dict[str, Any],
    *,
    done_file: str | None = None,
    message: str | None = None,
) -> tuple[str, str | None, Any]:
    """Map an explicit notify event kind to (event_type, dedup_key, payload)."""
    if event_kind == "poke":
        return "", None, None
    payload_val: Any = message
    if done_file and os.path.isfile(done_file) and os.path.getsize(done_file) > 0:
        payload_val = read_done_payload(done_file)
    gen = int(rec.get("task_generation") or 0)
    app_epoch = int(rec.get("approval_epoch") or 0)
    if event_kind == "done" and (payload_val is not None or message is not None or not done_file):
        return "completed", f"gen:{gen}:completed", payload_val
    if event_kind == "approval":
        return "waiting_approval", f"gen:{gen}:app:{app_epoch}:waiting_approval", payload_val
    if event_kind == "error":
        return "error", f"gen:{gen}:error", payload_val
    if event_kind == "progress":
        return "progress", None, payload_val
    return "", None, None


def poll_scope_once(
    scope_id: str,
    *,
    block_ids: list[str] | None = None,
    ad_hoc_blocks: dict[str, dict[str, Any]] | None = None,
    debounce: float = DEFAULT_DEBOUNCE,
    stall_timeout: float = DEFAULT_STALL_TIMEOUT,
    idle_timeout: float = DEFAULT_IDLE_TIMEOUT,
    ignore_children: bool = False,
    lines: int = 40,
    callback_cmd: str | None = None,
) -> tuple[list[dict[str, Any]], list[str], list[str]]:
    """Scan all active managed blocks in scope_id once and emit state transition events.

    Returns (new_events, active_block_ids, waiting_approval_block_ids).
    """
    registry = _load_registry()
    reg_blocks = registry.get("blocks") or {}

    targets: dict[str, dict[str, Any]] = {}
    if block_ids:
        for bid in block_ids:
            rec = reg_blocks.get(bid)
            if isinstance(rec, dict) and not rec.get("closed"):
                targets[bid] = dict(rec)
            elif ad_hoc_blocks and bid in ad_hoc_blocks:
                targets[bid] = dict(ad_hoc_blocks[bid])
            else:
                targets[bid] = {"block_id": bid, "task_generation": 1, "approval_epoch": 0}
    else:
        for bid, rec in reg_blocks.items():
            if not isinstance(rec, dict) or rec.get("closed"):
                continue
            if _record_matches_scope(rec, scope_id):
                targets[bid] = dict(rec)

    now_ms = int(time.time() * 1000)
    now_mono_ms = now_ms

    with _events_lock(scope_id):
        ev_state = _load_events_state(scope_id)
        blocks_tracker = ev_state.setdefault("blocks", {})

        to_scan: list[tuple[str, dict[str, Any]]] = []
        active_block_ids: list[str] = []
        waiting_approval_ids: list[str] = []

        for bid, rec in targets.items():
            tracker = blocks_tracker.setdefault(bid, {})
            gen = int(rec.get("task_generation") or 0)
            app_epoch = int(rec.get("approval_epoch") or 0)
            if tracker.get("generation") != gen:
                tracker["generation"] = gen
                tracker["idle_since_ms"] = None
                tracker["idle_epoch"] = 0
                tracker["approval_hits"] = 0
                tracker["error_hits"] = 0
                tracker["error_epoch"] = 0
                tracker["last_activity_ms"] = now_mono_ms
                tracker["last_child_pids"] = None
                tracker["stall_epoch"] = 0
            if tracker.get("approval_epoch") != app_epoch:
                tracker["approval_epoch"] = app_epoch
                tracker["approval_hits"] = 0
                tracker["last_activity_ms"] = now_mono_ms

            if _is_record_task_active(rec, tracker):
                to_scan.append((bid, rec))

        # Perform Rex I/O outside modifying ev_state, then commit atomically?
        # Keep lock held briefly or re-acquire; holding per-scope events lock avoids concurrent double-emit.
        new_events: list[dict[str, Any]] = []
        mark_done_blocks: list[str] = []
        mark_closed_blocks: list[str] = []

        for bid, rec in to_scan:
            tracker = blocks_tracker.setdefault(bid, {})
            gen = int(rec.get("task_generation") or 0)
            app_epoch = int(rec.get("approval_epoch") or 0)
            done_file = os.path.abspath(rec["done_file"]) if rec.get("done_file") else None

            try:
                details = get_block_details(
                    bid, session_id=rec.get("session_id"), capture_lines=lines
                )
            except RuntimeError as exc:
                ev = _append_event_locked(
                    ev_state,
                    scope_id=scope_id,
                    block_id=bid,
                    dedup_key=f"gen:{gen}:exited",
                    event_type="exited",
                    reason="block_gone",
                    rec=rec,
                    message=str(exc),
                )
                if ev:
                    new_events.append(ev)
                    mark_closed_blocks.append(bid)
                continue

            status = details["status"]
            tail_sig = "\n".join(details.get("tail_preview") or [])
            child_pids = _normalize_pids(details.get("child_pids"))
            baseline_pids = _normalize_pids(rec.get("baseline_child_pids"))
            baseline_set = set(baseline_pids)
            active_child_pids = [] if ignore_children else [p for p in child_pids if p not in baseline_set]
            has_active_children = bool(active_child_pids)
            prev_child_pids = tracker.get("last_child_pids")

            if status == "waiting_approval":
                hits = int(tracker.get("approval_hits") or 0) + 1
                tracker["approval_hits"] = hits
                tracker["error_hits"] = 0
                tracker["idle_since_ms"] = None
                tracker["last_activity_ms"] = now_mono_ms
                waiting_approval_ids.append(bid)
                if hits >= 2:
                    ev = _append_event_locked(
                        ev_state,
                        scope_id=scope_id,
                        block_id=bid,
                        dedup_key=f"gen:{gen}:app:{app_epoch}:waiting_approval",
                        event_type="waiting_approval",
                        reason="waiting_approval",
                        rec=rec,
                        done_file=done_file,
                        block_state=details,
                    )
                    if ev:
                        new_events.append(ev)
                active_block_ids.append(bid)
                continue

            tracker["approval_hits"] = 0

            if status == "error":
                err_hits = int(tracker.get("error_hits") or 0) + 1
                tracker["error_hits"] = err_hits
                tracker["idle_since_ms"] = None
                tracker["last_activity_ms"] = now_mono_ms
                if err_hits >= 2:
                    err_epoch = int(tracker.get("error_epoch") or 0)
                    ev = _append_event_locked(
                        ev_state,
                        scope_id=scope_id,
                        block_id=bid,
                        dedup_key=f"gen:{gen}:err:{err_epoch}:error",
                        event_type="error",
                        reason="error",
                        rec=rec,
                        done_file=done_file,
                        block_state=details,
                    )
                    if ev:
                        new_events.append(ev)
                active_block_ids.append(bid)
                continue

            if int(tracker.get("error_hits") or 0) > 0:
                err_epoch = int(tracker.get("error_epoch") or 0)
                if f"gen:{gen}:err:{err_epoch}:error" in (tracker.get("emitted_keys") or []):
                    tracker["error_epoch"] = err_epoch + 1
                tracker["error_hits"] = 0

            if done_file:
                if os.path.exists(done_file) and os.path.getsize(done_file) > 0:
                    time.sleep(0.25)
                    done_payload = read_done_payload(done_file)
                    ev = _append_event_locked(
                        ev_state,
                        scope_id=scope_id,
                        block_id=bid,
                        dedup_key=f"gen:{gen}:completed",
                        event_type="completed",
                        reason="done_file",
                        rec=rec,
                        done_file=done_file,
                        done_payload=done_payload,
                        block_state=details,
                    )
                    if ev:
                        new_events.append(ev)
                        mark_done_blocks.append(bid)
                    continue
                if status == "exited":
                    ev = _append_event_locked(
                        ev_state,
                        scope_id=scope_id,
                        block_id=bid,
                        dedup_key=f"gen:{gen}:exited",
                        event_type="exited",
                        reason="exited",
                        rec=rec,
                        done_file=done_file,
                        block_state=details,
                    )
                    if ev:
                        new_events.append(ev)
                    continue
                if status == "idle" and idle_timeout and idle_timeout > 0:
                    if tail_sig == tracker.get("last_output_sig"):
                        idle_since = tracker.get("idle_since_ms")
                        if idle_since is None:
                            tracker["idle_since_ms"] = now_mono_ms
                        elif (now_mono_ms - int(idle_since)) >= int(idle_timeout * 1000):
                            idle_epoch = int(tracker.get("idle_epoch") or 0)
                            ev = _append_event_locked(
                                ev_state,
                                scope_id=scope_id,
                                block_id=bid,
                                dedup_key=f"gen:{gen}:idle:{idle_epoch}:idle",
                                event_type="idle",
                                reason="idle_without_done",
                                rec=rec,
                                done_file=done_file,
                                block_state=details,
                                message=f"Idle without done_file for >= {idle_timeout:g}s",
                            )
                            if ev:
                                new_events.append(ev)
                    else:
                        idle_epoch = int(tracker.get("idle_epoch") or 0)
                        if f"gen:{gen}:idle:{idle_epoch}:idle" in (tracker.get("emitted_keys") or []):
                            tracker["idle_epoch"] = idle_epoch + 1
                        tracker["idle_since_ms"] = now_mono_ms
                else:
                    idle_epoch = int(tracker.get("idle_epoch") or 0)
                    if f"gen:{gen}:idle:{idle_epoch}:idle" in (tracker.get("emitted_keys") or []):
                        tracker["idle_epoch"] = idle_epoch + 1
                    tracker["idle_since_ms"] = None
            else:
                if status == "exited":
                    ev = _append_event_locked(
                        ev_state,
                        scope_id=scope_id,
                        block_id=bid,
                        dedup_key=f"gen:{gen}:exited",
                        event_type="completed",
                        reason="exited",
                        rec=rec,
                        block_state=details,
                    )
                    if ev:
                        new_events.append(ev)
                    continue
                if status == "idle" and not has_active_children:
                    children_stable = ignore_children or prev_child_pids is None or child_pids == prev_child_pids
                    if tail_sig == tracker.get("last_output_sig") and children_stable:
                        idle_since = tracker.get("idle_since_ms")
                        if idle_since is None:
                            tracker["idle_since_ms"] = now_mono_ms
                        elif (now_mono_ms - int(idle_since)) >= int(debounce * 1000):
                            ev = _append_event_locked(
                                ev_state,
                                scope_id=scope_id,
                                block_id=bid,
                                dedup_key=f"gen:{gen}:completed",
                                event_type="completed",
                                reason="idle_debounced",
                                rec=rec,
                                block_state=details,
                            )
                            if ev:
                                new_events.append(ev)
                            continue
                    else:
                        tracker["idle_since_ms"] = now_mono_ms
                elif status == "idle" and has_active_children and idle_timeout and idle_timeout > 0:
                    if tail_sig == tracker.get("last_output_sig") and child_pids == prev_child_pids:
                        idle_since = tracker.get("idle_since_ms")
                        if idle_since is None:
                            tracker["idle_since_ms"] = now_mono_ms
                        elif (now_mono_ms - int(idle_since)) >= int(idle_timeout * 1000):
                            idle_epoch = int(tracker.get("idle_epoch") or 0)
                            ev = _append_event_locked(
                                ev_state,
                                scope_id=scope_id,
                                block_id=bid,
                                dedup_key=f"gen:{gen}:idle:{idle_epoch}:idle",
                                event_type="idle",
                                reason="idle_with_children",
                                rec=rec,
                                block_state=details,
                                message=f"Idle with unchanged child process(es) {active_child_pids} for >= {idle_timeout:g}s",
                            )
                            if ev:
                                new_events.append(ev)
                    else:
                        idle_epoch = int(tracker.get("idle_epoch") or 0)
                        if f"gen:{gen}:idle:{idle_epoch}:idle" in (tracker.get("emitted_keys") or []):
                            tracker["idle_epoch"] = idle_epoch + 1
                        tracker["idle_since_ms"] = now_mono_ms
                else:
                    idle_epoch = int(tracker.get("idle_epoch") or 0)
                    if f"gen:{gen}:idle:{idle_epoch}:idle" in (tracker.get("emitted_keys") or []):
                        tracker["idle_epoch"] = idle_epoch + 1
                    tracker["idle_since_ms"] = None

            # Activity & stall tracking (fire stalled when busy/unknown with unchanged output and child PID set >= stall_timeout)
            prev_sig = tracker.get("last_output_sig")
            children_changed = (not ignore_children) and prev_child_pids is not None and child_pids != prev_child_pids
            if tail_sig != prev_sig or children_changed or status not in ("busy", "unknown"):
                tracker["last_output_sig"] = tail_sig
                tracker["last_child_pids"] = child_pids
                tracker["last_activity_ms"] = now_mono_ms
                if status not in ("busy", "unknown") or tail_sig != prev_sig or children_changed:
                    tracker["stall_epoch"] = int(tracker.get("stall_epoch") or 0) + (
                        1 if f"gen:{gen}:stall:{int(tracker.get('stall_epoch') or 0)}:stalled" in (tracker.get("emitted_keys") or []) else 0
                    )
            else:
                tracker["last_child_pids"] = child_pids
                if stall_timeout and stall_timeout > 0:
                    last_act = int(tracker.get("last_activity_ms") or now_mono_ms)
                    if (now_mono_ms - last_act) >= int(stall_timeout * 1000):
                        stall_epoch = int(tracker.get("stall_epoch") or 0)
                        ev = _append_event_locked(
                            ev_state,
                            scope_id=scope_id,
                            block_id=bid,
                            dedup_key=f"gen:{gen}:stall:{stall_epoch}:stalled",
                            event_type="stalled",
                            reason="stalled",
                            rec=rec,
                            done_file=done_file,
                            block_state=details,
                            message=f"No output or child process activity for >= {stall_timeout:g}s",
                        )
                        if ev:
                            new_events.append(ev)

            active_block_ids.append(bid)

        _save_events_state(scope_id, ev_state)

    for bid in mark_done_blocks:
        record_block_event_safe(bid, last_action="await", status_hint="completed")
    for bid in mark_closed_blocks:
        record_block_event_safe(bid, last_action="await", status_hint="exited", closed=True)

    for ev in new_events:
        _dispatch_callback_cmd(callback_cmd, ev)

    return new_events, active_block_ids, waiting_approval_ids


def build_orchestration_summary(
    conv_id: str | None = None,
    *,
    check_daemon: bool = True,
    daemon_running_override: bool | None = None,
) -> dict[str, Any]:
    """Compute live orchestration status for the current conversation."""
    scope_id = normalize_scope_id(conv_id)
    registry = _load_registry()
    reg_blocks = registry.get("blocks") or {}
    with _events_lock(scope_id):
        ev_state = _load_events_state(scope_id)

    ack_seq = int(ev_state.get("ack_seq") or 0)
    unacked = [
        ev for ev in (ev_state.get("events") or [])
        if int(ev.get("seq") or 0) > ack_seq and not ev.get("acked")
    ]
    blocks_tracker = ev_state.get("blocks") or {}

    active_blocks: list[str] = []
    for bid, rec in reg_blocks.items():
        if not isinstance(rec, dict) or not _record_matches_scope(rec, scope_id):
            continue
        if _is_record_task_active(rec, blocks_tracker.get(bid) or {}):
            active_blocks.append(bid)

    if daemon_running_override is not None:
        daemon_running = daemon_running_override
    elif check_daemon:
        daemon_running = bool(ping_watcher_daemon(scope_id))
    else:
        daemon_running = False

    if unacked:
        next_action = "consume_events"
        recommended = "subagent_ctl.py await --conv --json"
    elif active_blocks:
        next_action = "await_conv"
        recommended = "subagent_ctl.py await --conv --json"
    else:
        next_action = "idle"
        recommended = None

    return {
        "scope_id": scope_id,
        "active_blocks": active_blocks,
        "active_count": len(active_blocks),
        "unacked_events": len(unacked),
        "ack_seq": ack_seq,
        "next_seq": int(ev_state.get("next_seq") or 1),
        "daemon_running": daemon_running,
        "next_action": next_action,
        "recommended_command": recommended,
    }


def _has_active_scope_tasks(scope_id: str) -> bool:
    summary = build_orchestration_summary(None if scope_id == "_default" else scope_id)
    return bool(summary["active_count"] > 0 or summary["unacked_events"] > 0)


def ensure_watcher_daemon(
    scope_id: str,
    *,
    interval: float = DEFAULT_POLL_INTERVAL,
    debounce: float = DEFAULT_DEBOUNCE,
    stall_timeout: float = DEFAULT_STALL_TIMEOUT,
    idle_timeout: float = DEFAULT_IDLE_TIMEOUT,
    idle_ttl: float = DEFAULT_DAEMON_IDLE_TTL,
    callback_cmd: str | None = None,
    wait_ready_secs: float = 2.5,
) -> dict[str, Any] | None:
    """Ensure a background watcher daemon is running for scope_id; return ping info or None."""
    if _daemon_disabled():
        return None
    existing = ping_watcher_daemon(scope_id)
    if existing:
        return existing

    paths = resolve_watcher_paths(scope_id)
    cmd = [
        sys.executable,
        os.path.abspath(__file__),
        "daemon",
        "run",
        "--conv-id",
        scope_id,
        "--interval",
        str(interval),
        "--debounce",
        str(debounce),
        "--stall-timeout",
        str(stall_timeout),
        "--idle-timeout",
        str(idle_timeout),
        "--idle-ttl",
        str(idle_ttl),
    ]
    resolved_cb = (callback_cmd or os.environ.get(CALLBACK_CMD_ENV_VAR) or "").strip()
    if resolved_cb:
        cmd.extend(["--callback-cmd", resolved_cb])

    try:
        with open(paths["log_path"], "a", encoding="utf-8") as log_f:
            subprocess.Popen(
                cmd,
                stdin=subprocess.DEVNULL,
                stdout=log_f,
                stderr=log_f,
                start_new_session=True,
                close_fds=True,
                env=dict(os.environ),
            )
    except OSError:
        return None

    deadline = time.monotonic() + wait_ready_secs
    while time.monotonic() < deadline:
        info = ping_watcher_daemon(scope_id)
        if info:
            return info
        time.sleep(0.08)
    return None


def ensure_watcher_daemon_if_active(scope_id: str, **kwargs: Any) -> dict[str, Any] | None:
    """Best-effort auto-start watcher daemon only when active tasks actually exist in registry."""
    if _daemon_disabled():
        return None
    if not _has_active_scope_tasks(scope_id):
        return None
    return ensure_watcher_daemon(scope_id, **kwargs)


def run_watcher_daemon(
    scope_id: str,
    *,
    interval: float = DEFAULT_POLL_INTERVAL,
    debounce: float = DEFAULT_DEBOUNCE,
    stall_timeout: float = DEFAULT_STALL_TIMEOUT,
    idle_timeout: float = DEFAULT_IDLE_TIMEOUT,
    idle_ttl: float = DEFAULT_DAEMON_IDLE_TTL,
    callback_cmd: str | None = None,
) -> int:
    """Run the per-conversation event watcher daemon over a Unix Domain Socket."""
    try:
        import fcntl
    except ImportError:
        fcntl = None  # type: ignore[assignment]

    paths = resolve_watcher_paths(scope_id)
    lock_handle = None
    if fcntl is not None:
        lock_handle = open(paths["lock_path"], "a+", encoding="utf-8")
        try:
            fcntl.flock(lock_handle.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            lock_handle.close()
            return 0  # Another daemon already owns this scope

    sock_path = paths["socket_path"]
    if os.path.exists(sock_path):
        with contextlib.suppress(OSError):
            os.unlink(sock_path)

    server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    server.bind(sock_path)
    server.listen(32)
    server.settimeout(0.25)

    my_pid = os.getpid()
    _write_pid_info(paths["pid_path"], {
        "pid": my_pid,
        "scope_id": scope_id,
        "socket_path": sock_path,
        "started_at_ms": int(time.time() * 1000),
    })

    cond = threading.Condition()
    stop_flag = False
    active_waiters = 0
    latest_active_ids: list[str] = []
    last_activity_mono = time.monotonic()
    pending_notify_hints: list[dict[str, Any]] = []
    cur_debounce = debounce
    cur_stall_timeout = stall_timeout
    cur_idle_timeout = idle_timeout

    def _select_unacked(block_ids: list[str] | None) -> tuple[list[dict[str, Any]], int, int]:
        return get_unacked_events(scope_id, block_ids=block_ids)

    def _build_await_payload(
        status_label: str,
        events_list: list[dict[str, Any]],
        ack_seq: int,
        next_seq: int,
        active_ids: list[str],
    ) -> dict[str, Any]:
        delivered_max = max((int(ev.get("seq") or 0) for ev in events_list), default=ack_seq)
        summary = build_orchestration_summary(
            None if scope_id == "_default" else scope_id,
            daemon_running_override=True,
        )
        return {
            "ok": True,
            "status": status_label,
            "scope_id": scope_id,
            "events": events_list,
            "delivered_max_seq": delivered_max,
            "ack_seq": ack_seq,
            "next_seq": next_seq,
            "still_running": active_ids,
            "orchestration": summary,
        }

    def _handle_await_connection(conn: socket.socket, req: dict[str, Any]) -> None:
        nonlocal active_waiters, last_activity_mono, cur_debounce, cur_stall_timeout, cur_idle_timeout
        raw_block_ids = req.get("block_ids")
        block_ids = [str(b) for b in raw_block_ids] if isinstance(raw_block_ids, list) and raw_block_ids else None
        req_timeout = float(req.get("timeout") or 0.0)
        ack_before = req.get("ack_seq")
        if ack_before is not None:
            ack_events(scope_id, up_to_seq=int(ack_before))

        deadline = (time.monotonic() + req_timeout) if req_timeout > 0 else None
        with cond:
            updated_thresholds = False
            if req.get("debounce") is not None:
                val = float(req["debounce"])
                if val != cur_debounce:
                    cur_debounce = val
                    updated_thresholds = True
            if req.get("stall_timeout") is not None:
                val = float(req["stall_timeout"])
                if val != cur_stall_timeout:
                    cur_stall_timeout = val
                    updated_thresholds = True
            if req.get("idle_timeout") is not None:
                val = float(req["idle_timeout"])
                if val != cur_idle_timeout:
                    cur_idle_timeout = val
                    updated_thresholds = True
            active_waiters += 1
            last_activity_mono = time.monotonic()
            if updated_thresholds:
                cond.notify_all()
        try:
            while True:
                unacked, ack_seq, next_seq = _select_unacked(block_ids)
                if unacked:
                    payload = _build_await_payload("events", unacked, ack_seq, next_seq, latest_active_ids)
                    break
                with cond:
                    if stop_flag:
                        payload = _build_await_payload("stopped", [], ack_seq, next_seq, latest_active_ids)
                        break
                    cur_summary = build_orchestration_summary(
                        None if scope_id == "_default" else scope_id,
                        daemon_running_override=True,
                    )
                    cur_active = cur_summary["active_blocks"]
                    if block_ids:
                        cur_active = [bid for bid in cur_active if bid in set(block_ids)]
                    if not cur_active and not pending_notify_hints:
                        payload = _build_await_payload("all_done", [], ack_seq, next_seq, [])
                        break
                    if deadline is not None and time.monotonic() >= deadline:
                        payload = _build_await_payload("timeout", [], ack_seq, next_seq, cur_active)
                        break
                    wait_secs = 1.0 if deadline is None else max(0.05, min(1.0, deadline - time.monotonic()))
                    cond.wait(timeout=wait_secs)

            with contextlib.suppress(OSError):
                conn.sendall((json.dumps(payload, ensure_ascii=False) + "\n").encode("utf-8"))
        finally:
            with cond:
                active_waiters = max(0, active_waiters - 1)
                last_activity_mono = time.monotonic()
            with contextlib.suppress(OSError):
                conn.close()

    def _accept_loop() -> None:
        nonlocal stop_flag, last_activity_mono
        while True:
            with cond:
                if stop_flag:
                    break
            try:
                conn, _ = server.accept()
            except socket.timeout:
                continue
            except OSError:
                break

            try:
                conn.settimeout(5.0)
                chunks: list[bytes] = []
                while True:
                    chunk = conn.recv(65536)
                    if not chunk:
                        break
                    chunks.append(chunk)
                    if b"\n" in chunk:
                        break
                raw = b"".join(chunks).decode("utf-8", errors="replace").strip()
                if not raw:
                    conn.close()
                    continue
                req = json.loads(raw.splitlines()[0])
            except (OSError, ValueError):
                with contextlib.suppress(OSError):
                    conn.close()
                continue

            op = req.get("op")
            if op == "await":
                conn.settimeout(None)
                threading.Thread(target=_handle_await_connection, args=(conn, req), daemon=True).start()
                continue

            try:
                if op == "ping":
                    summary = build_orchestration_summary(
                        None if scope_id == "_default" else scope_id,
                        daemon_running_override=True,
                    )
                    resp: dict[str, Any] = {"ok": True, "pid": my_pid, "scope_id": scope_id, **summary}
                elif op == "notify":
                    with cond:
                        pending_notify_hints.append(req)
                        last_activity_mono = time.monotonic()
                        cond.notify_all()
                    resp = {"ok": True, "accepted": True}
                elif op in ("ack", "ack_seqs"):
                    raw_seqs = req.get("seqs")
                    parsed_seqs = (
                        [int(s) for s in raw_seqs if int(s) > 0]
                        if isinstance(raw_seqs, list)
                        else None
                    )
                    ack_res = ack_events(
                        scope_id,
                        up_to_seq=None if op == "ack_seqs" else req.get("seq"),
                        block_id=None if op == "ack_seqs" else req.get("block_id"),
                        seqs=parsed_seqs,
                    )
                    with cond:
                        last_activity_mono = time.monotonic()
                        cond.notify_all()
                    resp = {"ok": True, **ack_res}
                elif op == "stop":
                    with cond:
                        stop_flag = True
                        cond.notify_all()
                    resp = {"ok": True, "stopping": True}
                else:
                    resp = {"ok": False, "error": f"Unknown op: {op}"}
                conn.sendall((json.dumps(resp, ensure_ascii=False) + "\n").encode("utf-8"))
            except OSError:
                pass
            finally:
                with contextlib.suppress(OSError):
                    conn.close()

    accept_thread = threading.Thread(target=_accept_loop, daemon=True)
    accept_thread.start()

    try:
        while True:
            with cond:
                if stop_flag:
                    break
                hints = list(pending_notify_hints)
                pending_notify_hints.clear()

            # Process explicit notify hints first so fast callbacks without done_file still land immediately
            for hint in hints:
                hint_bid = str(hint.get("block_id") or "").strip()
                hint_ev = str(hint.get("event") or "done").strip()
                hint_file = str(hint.get("file") or "").strip() or None
                hint_msg = str(hint.get("message") or "").strip() or None
                if hint_bid and hint_ev in ("done", "error", "approval", "progress"):
                    registry = _load_registry()
                    rec = (registry.get("blocks") or {}).get(hint_bid)
                    if isinstance(rec, dict) and _record_matches_scope(rec, scope_id):
                        done_path = hint_file or rec.get("done_file")
                        ev_type, dedup, payload_val = _resolve_notify_event(
                            hint_ev, rec, done_file=done_path, message=hint_msg
                        )
                        if ev_type:
                            with _events_lock(scope_id):
                                ev_state = _load_events_state(scope_id)
                                emitted_ev = _append_event_locked(
                                    ev_state,
                                    scope_id=scope_id,
                                    block_id=hint_bid,
                                    dedup_key=dedup,
                                    event_type=ev_type,
                                    reason="notify",
                                    rec=rec,
                                    done_file=done_path,
                                    done_payload=payload_val,
                                    message=hint_msg,
                                )
                                _save_events_state(scope_id, ev_state)
                            if emitted_ev:
                                if ev_type == "completed":
                                    record_block_event_safe(hint_bid, last_action="notify", status_hint="completed")
                                _dispatch_callback_cmd(callback_cmd, emitted_ev)

            if not os.path.exists(paths["pid_path"]):
                with cond:
                    stop_flag = True
                    cond.notify_all()
                break

            with cond:
                scan_debounce = cur_debounce
                scan_stall_timeout = cur_stall_timeout
                scan_idle_timeout = cur_idle_timeout

            new_events, active_ids, _ = poll_scope_once(
                scope_id,
                debounce=scan_debounce,
                stall_timeout=scan_stall_timeout,
                idle_timeout=scan_idle_timeout,
                callback_cmd=callback_cmd,
            )

            with cond:
                latest_active_ids = list(active_ids)
                if new_events or active_ids or hints:
                    last_activity_mono = time.monotonic()
                if new_events or not active_ids:
                    cond.notify_all()
                unacked, _, _ = _select_unacked(None)
                if (
                    not active_ids
                    and not unacked
                    and active_waiters == 0
                    and idle_ttl > 0
                    and (time.monotonic() - last_activity_mono) >= idle_ttl
                ):
                    stop_flag = True
                    cond.notify_all()
                    break
                wait_timeout = max(0.2, interval)
                if not active_ids and not unacked and active_waiters == 0 and idle_ttl > 0:
                    remaining_idle = max(0.05, idle_ttl - (time.monotonic() - last_activity_mono))
                    wait_timeout = min(wait_timeout, remaining_idle)
                cond.wait(timeout=wait_timeout)
    finally:
        with cond:
            stop_flag = True
            cond.notify_all()
        with contextlib.suppress(OSError):
            server.close()
        accept_thread.join(timeout=1.5)
        pid_info = _read_pid_info(paths["pid_path"])
        if pid_info and pid_info.get("pid") == my_pid:
            with contextlib.suppress(OSError):
                os.unlink(paths["pid_path"])
            with contextlib.suppress(OSError):
                os.unlink(sock_path)
        if lock_handle is not None:
            if fcntl is not None:
                with contextlib.suppress(OSError):
                    fcntl.flock(lock_handle.fileno(), fcntl.LOCK_UN)
            with contextlib.suppress(OSError):
                lock_handle.close()
    return 0


def _await_via_daemon_or_local(
    scope_id: str,
    *,
    block_ids: list[str] | None = None,
    ad_hoc_blocks: dict[str, dict[str, Any]] | None = None,
    timeout: float = 0.0,
    interval: float = DEFAULT_POLL_INTERVAL,
    debounce: float = DEFAULT_DEBOUNCE,
    stall_timeout: float = DEFAULT_STALL_TIMEOUT,
    idle_timeout: float = DEFAULT_IDLE_TIMEOUT,
    ignore_children: bool = False,
    lines: int = 40,
    auto_ack: bool = True,
    use_daemon: bool = True,
    callback_cmd: str | None = None,
) -> dict[str, Any]:
    """Wait for events or completion via watcher daemon, falling back to in-process polling."""
    if use_daemon and not ad_hoc_blocks and not ignore_children and not _daemon_disabled():
        info = ensure_watcher_daemon(
            scope_id,
            interval=interval,
            debounce=debounce,
            stall_timeout=stall_timeout,
            idle_timeout=idle_timeout,
            callback_cmd=callback_cmd,
        )
        if info:
            paths = resolve_watcher_paths(scope_id)
            try:
                resp = _unix_rpc(
                    paths["socket_path"],
                    {
                        "op": "await",
                        "block_ids": block_ids,
                        "timeout": timeout,
                        "debounce": debounce,
                        "stall_timeout": stall_timeout,
                        "idle_timeout": idle_timeout,
                    },
                    timeout=(timeout + 5.0) if timeout > 0 else None,
                )
                events_list = list(resp.get("events") or [])
                if auto_ack and events_list:
                    delivered_seqs = [
                        int(ev.get("seq") or 0)
                        for ev in events_list
                        if int(ev.get("seq") or 0) > 0
                    ]
                    if delivered_seqs:
                        acked_via_daemon = False
                        try:
                            ack_res = _unix_rpc(
                                paths["socket_path"],
                                {"op": "ack_seqs", "seqs": delivered_seqs},
                                timeout=2.0,
                            )
                            if ack_res.get("ok"):
                                resp["ack_seq"] = ack_res.get("ack_seq", resp.get("ack_seq", 0))
                                acked_via_daemon = True
                        except (OSError, RuntimeError, ValueError):
                            acked_via_daemon = False
                        if not acked_via_daemon:
                            ack_res = ack_events(scope_id, seqs=delivered_seqs)
                            resp["ack_seq"] = ack_res["ack_seq"]
                        resp["orchestration"] = build_orchestration_summary(
                            None if scope_id == "_default" else scope_id
                        )
                return resp
            except (OSError, RuntimeError, ValueError):
                pass

    # Fallback: in-process event scanner sharing exact same event queue and state machine
    deadline = (time.monotonic() + timeout) if timeout and timeout > 0 else None
    while True:
        unacked, ack_seq, next_seq = get_unacked_events(scope_id, block_ids=block_ids)
        if unacked:
            delivered_seqs = [
                int(ev.get("seq") or 0)
                for ev in unacked
                if int(ev.get("seq") or 0) > 0
            ]
            delivered_max = max(delivered_seqs, default=ack_seq)
            if auto_ack and delivered_seqs:
                ack_seq = ack_events(scope_id, seqs=delivered_seqs)["ack_seq"]
            summary = build_orchestration_summary(None if scope_id == "_default" else scope_id)
            return {
                "ok": True,
                "status": "events",
                "scope_id": scope_id,
                "events": unacked,
                "delivered_max_seq": delivered_max,
                "ack_seq": ack_seq,
                "next_seq": next_seq,
                "still_running": summary["active_blocks"],
                "orchestration": summary,
            }

        new_events, active_ids, _ = poll_scope_once(
            scope_id,
            block_ids=block_ids,
            ad_hoc_blocks=ad_hoc_blocks,
            debounce=debounce,
            stall_timeout=stall_timeout,
            idle_timeout=idle_timeout,
            ignore_children=ignore_children,
            lines=lines,
            callback_cmd=callback_cmd,
        )
        if new_events:
            unacked, ack_seq, next_seq = get_unacked_events(scope_id, block_ids=block_ids)
            returned_events = unacked or new_events
            delivered_seqs = [
                int(ev.get("seq") or 0)
                for ev in returned_events
                if int(ev.get("seq") or 0) > 0
            ]
            delivered_max = max(delivered_seqs, default=ack_seq)
            if auto_ack and delivered_seqs:
                ack_seq = ack_events(scope_id, seqs=delivered_seqs)["ack_seq"]
            summary = build_orchestration_summary(None if scope_id == "_default" else scope_id)
            return {
                "ok": True,
                "status": "events",
                "scope_id": scope_id,
                "events": returned_events,
                "delivered_max_seq": delivered_max,
                "ack_seq": ack_seq,
                "next_seq": next_seq,
                "still_running": active_ids,
                "orchestration": summary,
            }

        if not active_ids:
            summary = build_orchestration_summary(None if scope_id == "_default" else scope_id)
            return {
                "ok": True,
                "status": "all_done",
                "scope_id": scope_id,
                "events": [],
                "delivered_max_seq": ack_seq,
                "ack_seq": ack_seq,
                "next_seq": next_seq,
                "still_running": [],
                "orchestration": summary,
            }

        if deadline is not None and time.monotonic() >= deadline:
            summary = build_orchestration_summary(None if scope_id == "_default" else scope_id)
            return {
                "ok": True,
                "status": "timeout",
                "scope_id": scope_id,
                "events": [],
                "delivered_max_seq": ack_seq,
                "ack_seq": ack_seq,
                "next_seq": next_seq,
                "still_running": active_ids,
                "orchestration": summary,
            }
        time.sleep(interval)


def cmd_await(args: argparse.Namespace) -> int:
    """Block until a managed subagent event arrives or all active tasks in the conversation finish."""
    scope_id = normalize_scope_id(getattr(args, "conv_id", None))
    block_ids = list(args.blocks) if getattr(args, "blocks", None) else None
    result = _await_via_daemon_or_local(
        scope_id,
        block_ids=block_ids,
        timeout=args.timeout,
        interval=args.interval,
        debounce=args.debounce,
        stall_timeout=args.stall_timeout,
        idle_timeout=args.idle_timeout,
        ignore_children=args.ignore_children,
        lines=args.lines,
        auto_ack=not args.no_ack,
        use_daemon=not args.no_daemon,
        callback_cmd=args.callback_cmd,
    )
    if args.json:
        print(json.dumps(result, ensure_ascii=False, indent=2))
    else:
        print(
            f"Await ({result['scope_id']}): status={result['status']} "
            f"events={len(result.get('events') or [])} still_running={len(result.get('still_running') or [])}"
        )
        for ev in result.get("events") or []:
            print(f"  [seq={ev.get('seq')}] {ev.get('block_id')} ({ev.get('agent_type')}): {ev.get('event')} ({ev.get('reason')})")
    return 2 if result.get("status") == "timeout" else 0


def cmd_notify(args: argparse.Namespace) -> int:
    """Push a subagent callback event to the conversation watcher daemon and event queue."""
    block_id = args.block
    registry = _load_registry()
    rec = (registry.get("blocks") or {}).get(block_id)
    if not isinstance(rec, dict):
        rec = {"block_id": block_id, "task_generation": 1, "approval_epoch": 0}
    explicit_conv = getattr(args, "conv_id", None)
    if explicit_conv:
        scope_id = explicit_conv.strip()
    elif str(rec.get("conversation_id") or "").strip():
        scope_id = str(rec["conversation_id"]).strip()
    else:
        scope_id = normalize_scope_id(None)

    done_file = os.path.abspath(args.file) if args.file else rec.get("done_file")
    message = args.message
    event_kind = args.event
    callback_cmd = getattr(args, "callback_cmd", None)

    delivered_to_daemon = False
    paths = resolve_watcher_paths(scope_id)
    if not _daemon_disabled() and os.path.exists(paths["socket_path"]):
        try:
            resp = _unix_rpc(
                paths["socket_path"],
                {
                    "op": "notify",
                    "block_id": block_id,
                    "event": event_kind,
                    "file": done_file,
                    "message": message,
                },
                timeout=2.0,
            )
            delivered_to_daemon = bool(resp.get("ok"))
        except (OSError, RuntimeError, ValueError):
            delivered_to_daemon = False

    emitted_ev: dict[str, Any] | None = None
    if not delivered_to_daemon:
        ev_type, dedup, payload_val = _resolve_notify_event(
            event_kind, rec, done_file=done_file, message=message
        )
        if ev_type:
            with _events_lock(scope_id):
                ev_state = _load_events_state(scope_id)
                emitted_ev = _append_event_locked(
                    ev_state,
                    scope_id=scope_id,
                    block_id=block_id,
                    dedup_key=dedup,
                    event_type=ev_type,
                    reason="notify",
                    rec=rec,
                    done_file=done_file,
                    done_payload=payload_val,
                    message=message,
                )
                _save_events_state(scope_id, ev_state)
            if emitted_ev:
                if ev_type == "completed":
                    record_block_event_safe(block_id, last_action="notify", status_hint="completed")
                _dispatch_callback_cmd(callback_cmd, emitted_ev)

    out: dict[str, Any] = {
        "ok": True,
        "block_id": block_id,
        "scope_id": scope_id,
        "event": event_kind,
        "delivered_to_daemon": delivered_to_daemon,
        "queued_event": emitted_ev,
    }
    if args.json:
        print(json.dumps(out, ensure_ascii=False, indent=2))
    else:
        print(f"Notified {event_kind} for {block_id} (daemon={delivered_to_daemon})")
    return 0


def cmd_events(args: argparse.Namespace) -> int:
    """Inspect persisted watcher events and current orchestration summary."""
    scope_id = normalize_scope_id(getattr(args, "conv_id", None))
    with _events_lock(scope_id):
        state = _load_events_state(scope_id)
    ack_seq = int(state.get("ack_seq") or 0)
    events = list(state.get("events") or [])
    if args.unacked:
        events = [ev for ev in events if int(ev.get("seq") or 0) > ack_seq and not ev.get("acked")]
    if args.limit > 0:
        events = events[-args.limit:]
    summary = build_orchestration_summary(None if scope_id == "_default" else scope_id)
    out = {
        "scope_id": scope_id,
        "ack_seq": ack_seq,
        "next_seq": int(state.get("next_seq") or 1),
        "events": events,
        "orchestration": summary,
    }
    if args.json:
        print(json.dumps(out, ensure_ascii=False, indent=2))
    else:
        print(f"Events ({scope_id}): ack_seq={ack_seq}, total_shown={len(events)}, active={summary['active_count']}")
        for ev in events:
            state_mark = "unacked" if int(ev.get("seq") or 0) > ack_seq and not ev.get("acked") else "acked"
            print(f"  [{ev.get('seq')}:{state_mark}] {ev.get('block_id')} -> {ev.get('event')} ({ev.get('reason')})")
    return 0


def cmd_ack(args: argparse.Namespace) -> int:
    """Acknowledge delivered watcher events so they are not re-emitted."""
    scope_id = normalize_scope_id(getattr(args, "conv_id", None))
    paths = resolve_watcher_paths(scope_id)
    res: dict[str, Any] | None = None
    if os.path.exists(paths["socket_path"]) and not _daemon_disabled():
        try:
            rpc_res = _unix_rpc(
                paths["socket_path"],
                {"op": "ack", "seq": args.seq, "block_id": args.block},
                timeout=2.0,
            )
            if rpc_res.get("ok"):
                res = rpc_res
        except (OSError, RuntimeError, ValueError):
            res = None
    if res is None:
        res = ack_events(scope_id, up_to_seq=args.seq, block_id=args.block)
    res["orchestration"] = build_orchestration_summary(None if scope_id == "_default" else scope_id)
    if args.json:
        print(json.dumps(res, ensure_ascii=False, indent=2))
    else:
        print(f"Acked {scope_id}: ack_seq={res.get('ack_seq')} (unacked={res.get('unacked_count')})")
    return 0


def cmd_daemon(args: argparse.Namespace) -> int:
    """Manage or run the per-conversation background watcher daemon."""
    scope_id = normalize_scope_id(getattr(args, "conv_id", None))
    action = args.daemon_action
    paths = resolve_watcher_paths(scope_id)

    if action == "run":
        return run_watcher_daemon(
            scope_id,
            interval=args.interval,
            debounce=args.debounce,
            stall_timeout=args.stall_timeout,
            idle_timeout=args.idle_timeout,
            idle_ttl=args.idle_ttl,
            callback_cmd=args.callback_cmd,
        )

    if action == "start":
        info = ensure_watcher_daemon(
            scope_id,
            interval=args.interval,
            debounce=args.debounce,
            stall_timeout=args.stall_timeout,
            idle_timeout=args.idle_timeout,
            idle_ttl=args.idle_ttl,
            callback_cmd=args.callback_cmd,
        )
        out = {"ok": bool(info), "scope_id": scope_id, "daemon": info}
        if args.json:
            print(json.dumps(out, ensure_ascii=False, indent=2))
        else:
            print(f"Daemon ({scope_id}): {'running pid=' + str(info.get('pid')) if info else 'not started'}")
        return 0 if info else 1

    if action == "stop":
        stopped = False
        if os.path.exists(paths["socket_path"]):
            try:
                resp = _unix_rpc(paths["socket_path"], {"op": "stop"}, timeout=2.0)
                stopped = bool(resp.get("ok"))
            except (OSError, RuntimeError, ValueError):
                stopped = False
        if not stopped:
            pid_info = _read_pid_info(paths["pid_path"])
            pid = int(pid_info.get("pid") or 0) if pid_info else 0
            if _is_pid_alive(pid):
                with contextlib.suppress(OSError):
                    os.kill(pid, 15)
                stopped = True
        out = {"ok": True, "scope_id": scope_id, "stopped": stopped}
        if args.json:
            print(json.dumps(out, ensure_ascii=False, indent=2))
        else:
            print(f"Daemon ({scope_id}): stopped={stopped}")
        return 0

    # status
    info = ping_watcher_daemon(scope_id)
    summary = build_orchestration_summary(None if scope_id == "_default" else scope_id)
    out = {
        "scope_id": scope_id,
        "running": bool(info),
        "daemon": info,
        "socket_path": paths["socket_path"],
        "events_path": paths["events_path"],
        "orchestration": summary,
    }
    if args.json:
        print(json.dumps(out, ensure_ascii=False, indent=2))
    else:
        print(f"Daemon ({scope_id}): running={bool(info)}, active={summary['active_count']}, unacked={summary['unacked_events']}")
    return 0


def cmd_watch(args: argparse.Namespace) -> int:
    """Watch one subagent (or the whole conversation with --conv) until true completion or stall/approval."""
    if getattr(args, "conv", False) or not args.block_id:
        scope_id = normalize_scope_id(getattr(args, "conv_id", None))
        await_res = _await_via_daemon_or_local(
            scope_id,
            timeout=args.timeout,
            interval=args.interval,
            debounce=args.debounce,
            stall_timeout=args.stall_timeout,
            idle_timeout=args.idle_timeout,
            ignore_children=args.ignore_children,
            lines=args.lines,
            auto_ack=not getattr(args, "no_ack", False),
            use_daemon=not getattr(args, "no_daemon", False),
            callback_cmd=getattr(args, "callback_cmd", None),
        )
        if args.json:
            print(json.dumps(await_res, ensure_ascii=False, indent=2))
        else:
            print(
                f"Watch --conv ({await_res['scope_id']}): status={await_res['status']} "
                f"events={len(await_res.get('events') or [])} still_running={len(await_res.get('still_running') or [])}"
            )
            for ev in await_res.get("events") or []:
                print(f"  [seq={ev.get('seq')}] {ev.get('block_id')} ({ev.get('agent_type')}): {ev.get('event')} ({ev.get('reason')})")
        return 2 if await_res.get("status") == "timeout" else 0

    block_id = args.block_id
    registry = _load_registry()
    reg_rec = (registry.get("blocks") or {}).get(block_id)
    reg_conv = str(reg_rec.get("conversation_id") or "").strip() if isinstance(reg_rec, dict) else ""
    scope_id = (
        getattr(args, "conv_id", None).strip()
        if getattr(args, "conv_id", None)
        else (reg_conv or normalize_scope_id(None))
    )

    done_file = os.path.abspath(args.done_file) if args.done_file else (
        os.path.abspath(reg_rec["done_file"]) if isinstance(reg_rec, dict) and reg_rec.get("done_file") else None
    )
    session_id = args.session or (reg_rec.get("session_id") if isinstance(reg_rec, dict) else None)
    if not session_id:
        try:
            session_id = resolve_block_labels(block_id)[0]
        except RuntimeError:
            session_id = None

    use_ad_hoc = not isinstance(reg_rec, dict) or bool(args.done_file and (not reg_rec.get("done_file") or os.path.abspath(reg_rec.get("done_file")) != done_file))
    ad_hoc_blocks = None
    if use_ad_hoc:
        ad_hoc_blocks = {
            block_id: {
                "block_id": block_id,
                "session_id": session_id,
                "done_file": done_file,
                "task_generation": int(reg_rec.get("task_generation") or 0) if isinstance(reg_rec, dict) else 0,
                "approval_epoch": int(reg_rec.get("approval_epoch") or 0) if isinstance(reg_rec, dict) else 0,
            }
        }

    await_res = _await_via_daemon_or_local(
        scope_id,
        block_ids=[block_id],
        ad_hoc_blocks=ad_hoc_blocks,
        timeout=args.timeout,
        interval=args.interval,
        debounce=args.debounce,
        stall_timeout=args.stall_timeout,
        idle_timeout=args.idle_timeout,
        ignore_children=args.ignore_children,
        lines=args.lines,
        auto_ack=not getattr(args, "no_ack", False),
        use_daemon=not getattr(args, "no_daemon", False) and not use_ad_hoc,
        callback_cmd=getattr(args, "callback_cmd", None),
    )

    events_list = [ev for ev in (await_res.get("events") or []) if ev.get("block_id") == block_id]
    matched_ev = events_list[-1] if events_list else None
    completed = False
    reason = "timeout" if await_res.get("status") == "timeout" else str(await_res.get("status") or "timeout")
    done_payload: Any = None
    last_details: dict[str, Any] = {}

    if matched_ev:
        completed = bool(matched_ev.get("completed"))
        reason = str(matched_ev.get("reason") or matched_ev.get("event") or "unknown")
        done_payload = matched_ev.get("done_payload")
        last_details = matched_ev.get("block_state") or {}
    elif await_res.get("status") == "all_done":
        if done_file and os.path.isfile(done_file) and os.path.getsize(done_file) > 0:
            completed = True
            reason = "done_file"
            done_payload = read_done_payload(done_file)
        with contextlib.suppress(RuntimeError):
            last_details = get_block_details(block_id, session_id=session_id, capture_lines=args.lines)
            if not completed and last_details.get("status") == "exited" and not done_file:
                completed = True
                reason = "exited"

    if not last_details:
        with contextlib.suppress(RuntimeError):
            last_details = get_block_details(block_id, session_id=session_id, capture_lines=args.lines)

    result: dict[str, Any] = {
        "block_id": block_id,
        "agent_type": last_details.get("agent_type") or (matched_ev.get("agent_type") if matched_ev else None),
        "completed": completed,
        "reason": reason,
        "block_state": last_details,
        "orchestration": await_res.get("orchestration") or build_orchestration_summary(None if scope_id == "_default" else scope_id),
    }
    if done_file:
        result["done_file"] = done_file
        if done_payload is not None:
            result["done_payload"] = done_payload

    record_block_event_safe(
        block_id,
        last_action="watch",
        session_id=session_id or last_details.get("session_id"),
        window_id=last_details.get("window_id"),
        label=last_details.get("block_label"),
        agent_type=result["agent_type"],
        cwd=last_details.get("cwd"),
        done_file=done_file,
        status_hint=f"completed={completed} reason={reason}",
    )

    if args.json:
        print(json.dumps(result, ensure_ascii=False, indent=2))
    else:
        print(f"Watch {block_id} ({result['agent_type']}): completed={completed} reason={reason}")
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

    reg_rec = (_load_registry().get("blocks") or {}).get(args.block_id)
    scope_id = (
        str(reg_rec.get("conversation_id") or "").strip()
        if isinstance(reg_rec, dict) and str(reg_rec.get("conversation_id") or "").strip()
        else normalize_scope_id(getattr(args, "conv_id", None))
    )
    if not _daemon_disabled():
        paths = resolve_watcher_paths(scope_id)
        if os.path.exists(paths["socket_path"]):
            with contextlib.suppress(OSError, RuntimeError, ValueError):
                _unix_rpc(paths["socket_path"], {"op": "notify", "block_id": args.block_id, "event": "poke"}, timeout=1.0)
        else:
            ensure_watcher_daemon_if_active(
                scope_id,
                stall_timeout=getattr(args, "stall_timeout", DEFAULT_STALL_TIMEOUT),
                idle_timeout=getattr(args, "idle_timeout", DEFAULT_IDLE_TIMEOUT),
                callback_cmd=getattr(args, "callback_cmd", None),
            )

    out: dict[str, Any] = {"block_id": args.block_id, "approved": True, "key": args.key, "text": args.text}
    if getattr(args, "await_after", False):
        time.sleep(0.3)
        await_res = _await_via_daemon_or_local(
            scope_id,
            timeout=getattr(args, "await_timeout", 0.0),
            stall_timeout=getattr(args, "stall_timeout", DEFAULT_STALL_TIMEOUT),
            idle_timeout=getattr(args, "idle_timeout", DEFAULT_IDLE_TIMEOUT),
            lines=getattr(args, "lines", 40),
            auto_ack=True,
            use_daemon=not getattr(args, "no_daemon", False),
            callback_cmd=getattr(args, "callback_cmd", None),
        )
        out["await_status"] = await_res.get("status")
        out["events"] = await_res.get("events") or []
        out["still_running"] = await_res.get("still_running") or []
        out["orchestration"] = await_res.get("orchestration")
        if args.json:
            print(json.dumps(out, ensure_ascii=False, indent=2))
        else:
            print(f"Approved {args.block_id} -> await={out['await_status']} events={len(out['events'])}")
        return 2 if await_res.get("status") == "timeout" else 0

    out["orchestration"] = build_orchestration_summary(None if scope_id == "_default" else scope_id)
    if args.json:
        print(json.dumps(out, ensure_ascii=False, indent=2))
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
    succeeded_snapshots: dict[str, dict[str, Any]] = {}
    errors: list[dict[str, str]] = []
    registry_blocks = _load_registry().get("blocks") or {} if args.close else {}

    for bid in target_ids:
        try:
            details = get_block_details(bid, session_id=args.session, capture_lines=5)
            if not details["managed"] and not args.allow_unmanaged:
                raise RuntimeError(
                    f"Block {bid} (tab={details['window_label']!r}) is not a managed subagent. "
                    "Refusing to stop/close user-managed pane without --allow-unmanaged."
                )
            scope = ["-s", details["session_id"]] if details.get("session_id") else []
            if args.close:
                if not getattr(args, "no_snapshot", False):
                    try:
                        snap = capture_block_snapshot(
                            bid,
                            details=details,
                            record=registry_blocks.get(bid) if isinstance(registry_blocks, dict) else None,
                        )
                        if snap:
                            succeeded_snapshots[bid] = snap
                    except Exception as snap_exc:  # noqa: BLE001 - snapshot is best-effort before close
                        print(f"Warning: failed to snapshot block {bid}: {snap_exc}", file=sys.stderr)
                run_rex(["block", "close", *scope, bid])
            else:
                run_rex(["send-key", *scope, "-b", bid, "ctrl+c"])
            succeeded.append(bid)
            succeeded_details[bid] = details
        except Exception as exc:
            errors.append({"block_id": bid, "error": str(exc)})

    for bid in succeeded:
        details = succeeded_details.get(bid) or {}
        snap = succeeded_snapshots.get(bid) or {}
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
            agent_session_id=snap.get("agent_session_id"),
            snapshot_file=snap.get("snapshot_file"),
            snapshot_at=snap.get("snapshot_at"),
            resume_command=snap.get("resume_command"),
            resume_mode=snap.get("resume_mode"),
        )

    if args.close and succeeded and not _daemon_disabled():
        reg_blocks_after = _load_registry().get("blocks") or {}
        scopes_to_wake: set[str] = set()
        for bid in succeeded:
            rec = reg_blocks_after.get(bid)
            if isinstance(rec, dict):
                scopes_to_wake.add(str(rec.get("conversation_id") or "").strip() or "_default")
        for sc in scopes_to_wake:
            sock = resolve_watcher_paths(sc)["socket_path"]
            if os.path.exists(sock):
                with contextlib.suppress(OSError, RuntimeError, ValueError):
                    _unix_rpc(sock, {"op": "notify", "block_id": succeeded[0], "event": "poke"}, timeout=1.0)

    if args.json:
        payload_out: dict[str, Any] = {
            "action": action,
            "succeeded": succeeded,
            "errors": errors,
            "orchestration": build_orchestration_summary(None),
        }
        if succeeded_snapshots:
            payload_out["snapshots"] = {
                bid: {
                    "snapshot_file": snap.get("snapshot_file"),
                    "resume_mode": snap.get("resume_mode"),
                    "resume_source": snap.get("resume_source"),
                    "agent_session_id": snap.get("agent_session_id"),
                }
                for bid, snap in succeeded_snapshots.items()
            }
        print(json.dumps(payload_out, ensure_ascii=False, indent=2))
    else:
        for bid in succeeded:
            print(f"Block {bid} {action}.")
        for err in errors:
            print(f"Error ({err['block_id']}): {err['error']}", file=sys.stderr)

    return 1 if errors and not succeeded else 0


def cmd_restore(args: argparse.Namespace) -> int:
    """Restore a previously closed subagent from its saved snapshot into a new Rex block."""
    source_block_id = args.block_id
    with _registry_lock():
        registry = _load_registry()
        blocks = registry.get("blocks") or {}
        record = blocks.get(source_block_id)
        if not isinstance(record, dict):
            raise RuntimeError(f"Block {source_block_id} was not found in the rex-superagent registry.")
        record = dict(record)
        chain_targets: list[str] = []
        seen_chain = {source_block_id}
        cur_rec = record
        while True:
            nxt = str(cur_rec.get("restored_to") or "").strip()
            if not nxt or nxt in seen_chain:
                break
            seen_chain.add(nxt)
            chain_targets.append(nxt)
            nxt_rec = blocks.get(nxt)
            if not isinstance(nxt_rec, dict):
                break
            cur_rec = nxt_rec

    # Idempotent guard: if this source block (or a descendant in its restore chain)
    # already has a live block, reuse it instead of spawning a duplicate session.
    for existing_target in reversed(chain_targets):
        try:
            existing_details = get_block_details(existing_target, capture_lines=5)
            if existing_details.get("block_id"):
                reused_result: dict[str, Any] = {
                    "restored": True,
                    "reused": True,
                    "source_block_id": source_block_id,
                    "block_id": existing_target,
                    "session_id": existing_details.get("session_id") or record.get("session_id"),
                    "window_id": existing_details.get("window_id"),
                    "placement": existing_details.get("placement") or "detached",
                    "label": existing_details.get("block_label") or record.get("label"),
                    "agent_type": existing_details.get("agent_type") or record.get("agent_type"),
                    "cwd": existing_details.get("cwd") or record.get("cwd"),
                    "resume_mode": record.get("resume_mode") or "native",
                }
                if record.get("agent_session_id"):
                    reused_result["agent_session_id"] = record["agent_session_id"]
                if args.json:
                    print(json.dumps(reused_result, ensure_ascii=False, indent=2))
                else:
                    print(f"Block {source_block_id} is already restored as live block {existing_target}")
                return 0
        except RuntimeError:
            continue

    snapshot_file = record.get("snapshot_file")
    snapshot = load_snapshot_file(snapshot_file)
    if not snapshot:
        raise RuntimeError(
            f"Block {source_block_id} has no usable snapshot on disk; cannot restore."
        )

    agent = normalize_agent(str(snapshot.get("agent_type") or record.get("agent_type") or ""))
    spec = load_agent_specs()[agent]
    if not spec["enabled"] and not getattr(args, "allow_disabled", False):
        raise RuntimeError(
            f"{agent} is disabled in {agent_config_path()}. "
            "Enable it or pass --allow-disabled to restore."
        )

    cwd = os.path.abspath(snapshot.get("cwd") or record.get("cwd") or os.getcwd())
    if not os.path.isdir(cwd):
        cwd = os.getcwd()

    topic = str(snapshot.get("topic") or record.get("topic") or "").strip()
    saved_label = str(snapshot.get("label") or record.get("label") or "").strip()
    if is_managed_name(agent, None, saved_label):
        label = saved_label
    else:
        label = format_managed_label(agent, topic or "Restored", None)

    agent_sid = snapshot.get("agent_session_id") or record.get("agent_session_id")
    saved_resume_cmd = snapshot.get("resume_command") or record.get("resume_command")
    cli_parts = build_resume_cli_parts(
        agent,
        spec,
        agent_session_id=str(agent_sid) if agent_sid else None,
        resume_command=saved_resume_cmd if isinstance(saved_resume_cmd, list) else None,
        model=snapshot.get("model") or record.get("model"),
        yolo=bool(snapshot.get("yolo", record.get("yolo", False))),
    )
    launch_line = " ".join(shlex_quote(p) for p in cli_parts)

    preferred_session = args.session or snapshot.get("session_id") or record.get("session_id")
    if preferred_session:
        try:
            run_rex_json(["session", "inspect", preferred_session, "--json"])
            session_info = {"session_id": preferred_session, "source": "snapshot"}
        except RuntimeError:
            session_info = resolve_or_create_session(None, cwd=cwd, create_if_missing=True, prefer_cwd_match=True)
    else:
        session_info = resolve_or_create_session(None, cwd=cwd, create_if_missing=True, prefer_cwd_match=True)
    session_id = session_info["session_id"]

    explicit_conv = (getattr(args, "conv_id", None) or "").strip()
    orig_conv = str(snapshot.get("conversation_id") or record.get("conversation_id") or "").strip()
    target_conv = explicit_conv if explicit_conv else orig_conv
    spawn_theme = resolve_spawn_theme(explicit_conv or None) or resolve_spawn_theme(orig_conv or None)
    term_meta = snapshot.get("terminal") if isinstance(snapshot.get("terminal"), dict) else {}
    cols = max(20, int(getattr(args, "cols", None) or term_meta.get("cols") or 120))
    rows = max(8, int(getattr(args, "rows", None) or term_meta.get("rows") or 36))

    placement = "placed" if getattr(args, "window", False) else "detached"
    if placement == "placed":
        created = run_rex_json(["window", "new", "-s", session_id, label, "-c", cwd, "--focus=false", "--json"])
        block_ids = created.get("block_ids") or []
        if not block_ids:
            raise RuntimeError(f"Rex did not return block_ids: {created}")
        new_block_id = block_ids[0]
        window_id = created.get("window_id")
        time.sleep(0.4)
        apply_block_theme_safe(new_block_id, spawn_theme, session_id=session_id)
        send_prompt_to_block(new_block_id, launch_line, session_id=session_id)
    else:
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
        new_block_id = created.get("block_id")
        if not new_block_id:
            raise RuntimeError(f"Rex did not return block_id: {created}")
        window_id = None

    resume_mode = "native" if (agent_sid or (isinstance(saved_resume_cmd, list) and len(saved_resume_cmd) > len(spec["cli"]))) else "fresh"
    orig_created_at = record.get("created_at") or snapshot.get("created_at")
    orig_updated_at = record.get("updated_at") or orig_created_at
    record_block_event_safe(
        new_block_id,
        last_action="restore",
        session_id=session_id,
        window_id=window_id,
        placement=placement,
        label=label,
        topic=topic or (label.split(" - ", 1)[1] if " - " in label else label),
        agent_type=agent,
        cwd=cwd,
        model=str(snapshot.get("model") or record.get("model") or "default"),
        yolo=bool(snapshot.get("yolo", record.get("yolo", False))),
        conv_id_override=target_conv,
        task_text=snapshot.get("task_summary") or record.get("task_summary") or None,
        done_file=snapshot.get("done_file") or record.get("done_file") or None,
        status_hint="restoring",
        agent_session_id=str(agent_sid) if agent_sid else None,
        resume_mode=resume_mode,
        restored_from=source_block_id,
        restored_at=int(time.time() * 1000),
        created_at_override=orig_created_at if isinstance(orig_created_at, (int, float)) else None,
        updated_at_override=orig_updated_at if isinstance(orig_updated_at, (int, float)) else None,
    )
    record_block_event_safe(
        source_block_id,
        last_action="restore",
        restored_to=new_block_id,
        closed=True,
        use_env_conv=False,
        preserve_updated_at=True,
    )

    result: dict[str, Any] = {
        "restored": True,
        "source_block_id": source_block_id,
        "block_id": new_block_id,
        "session_id": session_id,
        "window_id": window_id,
        "placement": placement,
        "label": label,
        "agent_type": agent,
        "cwd": cwd,
        "command": launch_line,
        "resume_mode": resume_mode,
    }
    if agent_sid:
        result["agent_session_id"] = agent_sid

    if args.json:
        print(json.dumps(result, ensure_ascii=False, indent=2))
    else:
        print(f"Restored {agent} from {source_block_id} into block {new_block_id} ({resume_mode})")
    return 0


def build_parser() -> argparse.ArgumentParser:
    raw = argparse.RawDescriptionHelpFormatter
    parser = argparse.ArgumentParser(
        prog="subagent_ctl.py",
        description=(
            "Rex Superagent Subagent Controller.\n\n"
            "Agent routing config: $REX_SUPERAGENT_CONFIG or ~/.rex-superagent/agents.json.\n"
            "Missing/invalid user config falls back to the bundled config/agents.default.json.\n"
            "Use agents before dispatch; init-config creates defaults without overwriting existing files.\n\n"
            "Rex CLI lookup order:\n"
            "  REX_BIN -> PATH -> macOS RexServer/Versions/{Current,*} -> ~/.local/bin -> system bin dirs\n\n"
            "Session resolution order (list/spawn/stop --all):\n"
            "  1. --session\n"
            "  2. Explicit --cwd match against existing sessions (including parent git repo root)\n"
            "  3. $REX_BLOCK current session\n"
            "  4. Current pwd match against existing sessions\n"
            "  5. spawn only: auto-create session labeled with directory basename (list returns session_source='none')\n\n"
            "Block commands (inspect/send/wait/watch/approve/stop <block_id>) auto-resolve their session via block inspect.\n"
            "Per-conversation event bus commands (await/notify/events/ack/daemon) coordinate async callbacks without 600s timeouts.\n"
            "Managed tabs follow '<Prefix> - <topic>' using configured prefixes; user-renamed or personal tabs are unmanaged\n"
            "and refused by send/approve/stop unless --allow-unmanaged is explicitly passed."
        ),
        epilog=(
            "Examples:\n"
            "  subagent_ctl.py agents\n"
            "  subagent_ctl.py init-config --json\n"
            "  subagent_ctl.py list --json\n"
            "  subagent_ctl.py temp-dir --cwd /path/to/repo --json\n"
            "  subagent_ctl.py spawn --agent opencode --cwd /path/to/repo --topic EditRouter --wait-ready --auto-done --task '...' --json\n"
            "  subagent_ctl.py send <block_id> --task '...' --auto-done --await --json\n"
            "  subagent_ctl.py await --conv --json\n"
            "  subagent_ctl.py watch <block_id> --done-file <path> --json\n"
            "  subagent_ctl.py approve <block_id> --await --json\n"
            "  subagent_ctl.py events --unacked --json\n"
            "  subagent_ctl.py stop <block_id> --close\n\n"
            "Run `subagent_ctl.py <subcommand> --help` for full options and behavior of each subcommand."
        ),
        formatter_class=raw,
    )
    sub = parser.add_subparsers(dest="command", required=True)

    p_agents = sub.add_parser("agents", help="Show effective agent configuration and routing roles (Markdown by default)")
    p_agents.add_argument("--json", action="store_true", help="Output JSON including version, config_path, and config_exists")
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
        help="Conversation ID to bind in the registry (default: $REX_SUPERAGENT_CONVERSATION_ID / $DSH_SESSION_ID / $ANTIGRAVITY_CONVERSATION_ID / $OPENCODE_SESSION_ID)",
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
    p_spawn.add_argument("--await", "--watch", dest="await_after", action="store_true", help="Immediately enter event-bus callback wait after dispatching")
    p_spawn.add_argument("--await-timeout", type=float, default=0.0, help="Await timeout in seconds (default: 0 = unlimited)")
    p_spawn.add_argument("--stall-timeout", type=float, default=DEFAULT_STALL_TIMEOUT, help="Stall detection window in seconds when awaiting (default: 900)")
    p_spawn.add_argument("--idle-timeout", type=float, default=DEFAULT_IDLE_TIMEOUT, help="Idle-without-done-file wakeup threshold in seconds when awaiting (default: 180; 0 disables)")
    p_spawn.add_argument("--no-daemon", action="store_true", help="Run in-process without starting background watcher daemon")
    p_spawn.add_argument("--callback-cmd", help="External shell command invoked asynchronously on watcher events")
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
            "Use --auto-done or --done-file to attach [Completion Contract] and pair with `await --conv` (or pass --await)."
        ),
        epilog=(
            "Example:\n"
            "  subagent_ctl.py send <block_id> --task 'Continue with ...' --auto-done --await --json"
        ),
        formatter_class=raw,
    )
    p_send.add_argument("block_id", help="Target Rex block ID")
    p_send.add_argument("--session", help="Session that holds the block (optional; auto-resolved)")
    p_send.add_argument(
        "--conv-id",
        help="Conversation ID to bind in the registry (default: $REX_SUPERAGENT_CONVERSATION_ID / $DSH_SESSION_ID / $ANTIGRAVITY_CONVERSATION_ID / $OPENCODE_SESSION_ID)",
    )
    p_send.add_argument("--task", help="Prompt text to send")
    p_send.add_argument("--task-file", help="Read prompt text from file")
    p_send.add_argument("--done-file", help="Sentinel file path for completion contract")
    p_send.add_argument("--auto-done", action="store_true", help="Auto-generate a sentinel file in gitignored workspace temp dir")
    p_send.add_argument("--force", action="store_true", help="Send even if subagent appears busy")
    p_send.add_argument("--allow-unmanaged", action="store_true", help="Allow sending to unmanaged/user-renamed panes")
    p_send.add_argument("--wait", action="store_true", help="Wait synchronously for subagent to return to idle")
    p_send.add_argument("--await", "--watch", dest="await_after", action="store_true", help="Immediately enter event-bus callback wait after sending")
    p_send.add_argument("--await-timeout", type=float, default=0.0, help="Await timeout in seconds (default: 0 = unlimited)")
    p_send.add_argument("--stall-timeout", type=float, default=DEFAULT_STALL_TIMEOUT, help="Stall detection window in seconds when awaiting (default: 900)")
    p_send.add_argument("--idle-timeout", type=float, default=DEFAULT_IDLE_TIMEOUT, help="Idle-without-done-file wakeup threshold in seconds when awaiting (default: 180; 0 disables)")
    p_send.add_argument("--no-daemon", action="store_true", help="Run in-process without starting background watcher daemon")
    p_send.add_argument("--callback-cmd", help="External shell command invoked asynchronously on watcher events")
    p_send.add_argument("--timeout", type=float, default=180.0, help="Wait timeout in seconds (default: 180)")
    p_send.add_argument("--lines", type=int, default=30, help="Tail lines after wait (default: 30)")
    p_send.add_argument("--json", action="store_true", help="Output JSON")
    p_send.set_defaults(func=cmd_send)

    p_wait = sub.add_parser(
        "wait",
        help="Synchronously wait for a short task to return to idle (no sentinel)",
        description="Poll until the block reaches idle/exited or times out. For async tasks, prefer `await --conv` or `watch`.",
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
        help="Watch a subagent (or --conv) until completion, approval, stall, or explicit timeout",
        description=(
            "Monitor a specific block or all active blocks in the conversation (--conv) using the persistent event queue.\n"
            "Default --timeout is 0 (unlimited, never drops mid-task due to 600s cutoff); uses --stall-timeout (default 900s) for silent hangs."
        ),
        epilog=(
            "Examples (run in background for async callback):\n"
            "  subagent_ctl.py watch --conv --json\n"
            "  subagent_ctl.py watch <block_id> --done-file /path/to/repo/.tmp/rex-done-....json --json"
        ),
        formatter_class=raw,
    )
    p_watch.add_argument("block_id", nargs="?", help="Target Rex block ID (optional when --conv is used)")
    p_watch.add_argument("--conv", action="store_true", help="Watch all active blocks in the current conversation")
    p_watch.add_argument("--conv-id", help="Explicit conversation ID override")
    p_watch.add_argument("--session", help="Session that holds the block (optional; auto-resolved)")
    p_watch.add_argument("--done-file", help="Sentinel file path to wait for (recommended)")
    p_watch.add_argument("--timeout", type=float, default=0.0, help="Hard timeout in seconds (default: 0 = unlimited)")
    p_watch.add_argument("--stall-timeout", type=float, default=DEFAULT_STALL_TIMEOUT, help="Silent hang threshold in seconds (default: 900; 0 disables)")
    p_watch.add_argument("--idle-timeout", type=float, default=DEFAULT_IDLE_TIMEOUT, help="Idle-without-done-file wakeup threshold in seconds (default: 180; 0 disables)")
    p_watch.add_argument("--interval", type=float, default=DEFAULT_POLL_INTERVAL, help="Polling interval in seconds (default: 2)")
    p_watch.add_argument("--debounce", type=float, default=DEFAULT_DEBOUNCE, help="Idle stability window in seconds in fallback mode (default: 6)")
    p_watch.add_argument("--ignore-children", action="store_true", help="Ignore child PIDs in fallback mode")
    p_watch.add_argument("--no-ack", action="store_true", help="Do not auto-ack delivered events")
    p_watch.add_argument("--no-daemon", action="store_true", help="Poll in-process without background watcher daemon")
    p_watch.add_argument("--callback-cmd", help="External shell command invoked asynchronously on watcher events")
    p_watch.add_argument("--lines", type=int, default=40, help="Tail lines to return (default: 40)")
    p_watch.add_argument("--json", action="store_true", help="Output JSON")
    p_watch.set_defaults(func=cmd_watch)

    p_await = sub.add_parser(
        "await",
        help="Wait via per-conversation event bus for next subagent callback or all-done",
        description=(
            "Connect to (or auto-start) the per-conversation watcher daemon and block until an unacknowledged\n"
            "subagent event arrives (completed, waiting_approval, idle, progress, exited, stalled, error) or all active tasks finish.\n"
            "Default --timeout is 0 (no artificial cutoff while agents are active)."
        ),
        epilog=(
            "Examples:\n"
            "  subagent_ctl.py await --conv --json\n"
            "  subagent_ctl.py await --block <id1> <id2> --json"
        ),
        formatter_class=raw,
    )
    p_await.add_argument("--conv", action="store_true", default=True, help="Aggregate all active tasks in current conversation (default)")
    p_await.add_argument("--block", dest="blocks", action="append", help="Optional specific block ID(s) to filter")
    p_await.add_argument("--conv-id", help="Explicit conversation ID override")
    p_await.add_argument("--timeout", type=float, default=0.0, help="Hard timeout in seconds (default: 0 = unlimited)")
    p_await.add_argument("--stall-timeout", type=float, default=DEFAULT_STALL_TIMEOUT, help="Silent hang threshold in seconds (default: 900; 0 disables)")
    p_await.add_argument("--idle-timeout", type=float, default=DEFAULT_IDLE_TIMEOUT, help="Idle-without-done-file wakeup threshold in seconds (default: 180; 0 disables)")
    p_await.add_argument("--interval", type=float, default=DEFAULT_POLL_INTERVAL, help="Polling interval in seconds (default: 2)")
    p_await.add_argument("--debounce", type=float, default=DEFAULT_DEBOUNCE, help="Idle stability window in seconds without done-file (default: 6)")
    p_await.add_argument("--ignore-children", action="store_true", help="Ignore child PIDs in fallback mode")
    p_await.add_argument("--no-ack", action="store_true", help="Keep delivered events unacked until explicit `ack`")
    p_await.add_argument("--no-daemon", action="store_true", help="Poll in-process without background watcher daemon")
    p_await.add_argument("--callback-cmd", help="External shell command invoked asynchronously on watcher events")
    p_await.add_argument("--lines", type=int, default=40, help="Tail lines in block_state (default: 40)")
    p_await.add_argument("--json", action="store_true", help="Output JSON")
    p_await.set_defaults(func=cmd_await)

    p_notify = sub.add_parser(
        "notify",
        help="Push an immediate callback event from a subagent or hook to the watcher daemon",
        description="Trigger immediate wake-up on the conversation watcher daemon (and persist event if daemon is absent).",
        epilog=(
            "Example:\n"
            "  subagent_ctl.py notify --block <block_id> --event done --file /path/to/.tmp/rex-done-....json"
        ),
        formatter_class=raw,
    )
    p_notify.add_argument("--block", required=True, help="Source Rex block ID")
    p_notify.add_argument("--event", choices=["done", "approval", "error", "progress"], default="done", help="Callback event type")
    p_notify.add_argument("--file", help="Done sentinel file path")
    p_notify.add_argument("--message", help="Optional brief summary message")
    p_notify.add_argument("--conv-id", help="Explicit conversation ID override")
    p_notify.add_argument("--callback-cmd", help="External shell command invoked asynchronously when queued directly")
    p_notify.add_argument("--json", action="store_true", help="Output JSON")
    p_notify.set_defaults(func=cmd_notify)

    p_events = sub.add_parser(
        "events",
        help="Inspect persisted watcher events and current conversation orchestration state",
        formatter_class=raw,
    )
    p_events.add_argument("--conv-id", help="Explicit conversation ID override")
    p_events.add_argument("--unacked", action="store_true", help="Only list unacknowledged events")
    p_events.add_argument("--limit", type=int, default=20, help="Maximum events to show (default: 20)")
    p_events.add_argument("--json", action="store_true", help="Output JSON")
    p_events.set_defaults(func=cmd_events)

    p_ack = sub.add_parser(
        "ack",
        help="Acknowledge delivered watcher events",
        formatter_class=raw,
    )
    p_ack.add_argument("--seq", type=int, help="Acknowledge all events up to sequence number")
    p_ack.add_argument("--block", help="Acknowledge events belonging to a specific block ID")
    p_ack.add_argument("--conv-id", help="Explicit conversation ID override")
    p_ack.add_argument("--json", action="store_true", help="Output JSON")
    p_ack.set_defaults(func=cmd_ack)

    p_daemon = sub.add_parser(
        "daemon",
        help="Manage or inspect the per-conversation background watcher daemon",
        formatter_class=raw,
    )
    p_daemon.add_argument("daemon_action", choices=["start", "stop", "status", "run"], help="Daemon action")
    p_daemon.add_argument("--conv-id", help="Explicit conversation ID override")
    p_daemon.add_argument("--interval", type=float, default=DEFAULT_POLL_INTERVAL, help="Polling interval in seconds (default: 2)")
    p_daemon.add_argument("--debounce", type=float, default=DEFAULT_DEBOUNCE, help="Debounce window in seconds (default: 6)")
    p_daemon.add_argument("--stall-timeout", type=float, default=DEFAULT_STALL_TIMEOUT, help="Stall threshold in seconds (default: 900)")
    p_daemon.add_argument("--idle-timeout", type=float, default=DEFAULT_IDLE_TIMEOUT, help="Idle-without-done-file wakeup threshold in seconds (default: 180; 0 disables)")
    p_daemon.add_argument("--idle-ttl", type=float, default=DEFAULT_DAEMON_IDLE_TTL, help="Auto-exit seconds after all tasks finish (default: 120)")
    p_daemon.add_argument("--callback-cmd", help="External shell command invoked asynchronously on watcher events")
    p_daemon.add_argument("--json", action="store_true", help="Output JSON")
    p_daemon.set_defaults(func=cmd_daemon)

    p_approve = sub.add_parser(
        "approve",
        help="Approve an interactive confirmation / trust-directory prompt in a subagent pane",
        description="Send optional text (e.g. --text y) and key (default: enter) to confirm a waiting_approval prompt.",
        epilog=(
            "Examples:\n"
            "  subagent_ctl.py approve <block_id> --await --json\n"
            "  subagent_ctl.py approve <block_id> --text y --json"
        ),
        formatter_class=raw,
    )
    p_approve.add_argument("block_id", help="Target Rex block ID")
    p_approve.add_argument("--session", help="Session that holds the block (optional; auto-resolved)")
    p_approve.add_argument("--conv-id", help="Explicit conversation ID override")
    p_approve.add_argument("--text", help="Optional text to type before pressing key (e.g. 'y')")
    p_approve.add_argument("--key", default="enter", help="Key to press (default: enter)")
    p_approve.add_argument("--allow-unmanaged", action="store_true", help="Allow approving unmanaged panes")
    p_approve.add_argument("--await", "--watch", dest="await_after", action="store_true", help="Continue waiting on event bus immediately after approving")
    p_approve.add_argument("--await-timeout", type=float, default=0.0, help="Await timeout in seconds (default: 0 = unlimited)")
    p_approve.add_argument("--stall-timeout", type=float, default=DEFAULT_STALL_TIMEOUT, help="Stall detection window in seconds when awaiting (default: 900)")
    p_approve.add_argument("--idle-timeout", type=float, default=DEFAULT_IDLE_TIMEOUT, help="Idle-without-done-file wakeup threshold in seconds when awaiting (default: 180; 0 disables)")
    p_approve.add_argument("--no-daemon", action="store_true", help="Poll in-process without background watcher daemon")
    p_approve.add_argument("--callback-cmd", help="External shell command invoked asynchronously on watcher events")
    p_approve.add_argument("--lines", type=int, default=40, help="Tail lines in block_state when awaiting (default: 40)")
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
    p_stop.add_argument("--session", help="Target session ID (optional; auto-resolved for block_ids)")
    p_stop.add_argument("--cwd", help="Working directory used for pwd-matched session lookup when using --all")
    p_stop.add_argument("--close", action="store_true", help="Close the block(s) instead of sending Ctrl+C")
    p_stop.add_argument("--no-snapshot", action="store_true", help="Skip saving terminal & resume snapshot before closing")
    p_stop.add_argument("--allow-unmanaged", action="store_true", help="Allow stopping unmanaged/user-renamed panes")
    p_stop.add_argument("--json", action="store_true", help="Output JSON")
    p_stop.set_defaults(func=cmd_stop)

    p_restore = sub.add_parser(
        "restore",
        help="Restore an exited managed subagent from its saved snapshot into a new Rex block",
        description=(
            "Restore a previously closed managed subagent using the snapshot saved before closing. "
            "Resumes the native agent CLI session when available and preserves label, cwd, conversation_id, and theme."
        ),
        epilog=(
            "Examples:\n"
            "  subagent_ctl.py restore <block_id> --json\n"
            "  subagent_ctl.py restore <block_id> --window --json"
        ),
        formatter_class=raw,
    )
    p_restore.add_argument("block_id", help="Source exited block ID with a saved snapshot")
    p_restore.add_argument("--session", help="Override target Rex session ID")
    p_restore.add_argument("--conv-id", help="Override conversation ID for registry/theme attribution")
    p_restore.add_argument("--window", action="store_true", help="Restore into a visible Rex tab instead of a detached block")
    p_restore.add_argument("--cols", type=int, help="Terminal columns override for detached block")
    p_restore.add_argument("--rows", type=int, help="Terminal rows override for detached block")
    p_restore.add_argument("--allow-disabled", action="store_true", help="Allow restoring an agent currently disabled in config")
    p_restore.add_argument("--json", action="store_true", help="Output JSON")
    p_restore.set_defaults(func=cmd_restore)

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
