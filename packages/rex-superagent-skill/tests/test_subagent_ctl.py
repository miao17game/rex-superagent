import contextlib
import copy
import importlib.util
import io
import json
import os
from pathlib import Path
import re
import shlex
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest import mock


SKILL_ROOT = Path(__file__).resolve().parent.parent
SCRIPT_PATH = SKILL_ROOT / "scripts" / "subagent_ctl.py"
MODULE_SPEC = importlib.util.spec_from_file_location("subagent_ctl", SCRIPT_PATH)
controller = importlib.util.module_from_spec(MODULE_SPEC)
MODULE_SPEC.loader.exec_module(controller)


class AgentConfigTests(unittest.TestCase):
    def setUp(self):
        self.temp_dir = tempfile.TemporaryDirectory(prefix="rex-agent-config-")
        self.addCleanup(self.temp_dir.cleanup)
        self.root = Path(self.temp_dir.name)
        self.config_path = self.root / "config" / "agents.json"
        self.environment = mock.patch.dict(os.environ, {
            "REX_SUPERAGENT_CONFIG": str(self.config_path),
            "REX_SUPERAGENT_REGISTRY": str(self.root / "state" / "registry.json"),
            "REX_SUPERAGENT_NO_DAEMON": "1",
            "HOME": str(self.root),
        })
        self.environment.start()
        self.addCleanup(self.environment.stop)

    def write_config(self, agents, version=1):
        self.config_path.parent.mkdir(parents=True, exist_ok=True)
        self.config_path.write_text(json.dumps({"version": version, "agents": agents}, ensure_ascii=False), encoding="utf-8")

    def run_cli(self, *arguments):
        result = subprocess.run(
            [sys.executable, str(SCRIPT_PATH), *arguments],
            capture_output=True,
            text=True,
            check=True,
        )
        return result, json.loads(result.stdout)

    def run_command(self, *arguments):
        args = controller.build_parser().parse_args(arguments)
        output = io.StringIO()
        with contextlib.redirect_stdout(output):
            self.assertEqual(args.func(args), 0)
        return json.loads(output.getvalue())

    def spawn(self, agent="codex", *arguments):
        args = controller.build_parser().parse_args([
            "spawn", "--agent", agent, "--cwd", str(self.root), "--topic", "Config Test", "--detached", "--json", *arguments,
        ])
        output = io.StringIO()
        with mock.patch.object(controller, "resolve_or_create_session", return_value={"session_id": "session:test", "source": "explicit"}), \
                mock.patch.object(controller, "run_rex_json", return_value={"block_id": "block:test"}) as rex_call, \
                mock.patch.object(controller, "record_block_event_safe") as record_event, \
                contextlib.redirect_stdout(output):
            self.assertEqual(controller.cmd_spawn(args), 0)
        result = json.loads(output.getvalue())
        payload = json.loads(rex_call.call_args[0][0][-1])
        self.assertEqual(payload["label"], result["label"])
        self.assertEqual(payload["options"]["initial_input"], result["command"] + "\n")
        self.assertEqual(record_event.call_args[1]["model"], result["model"])
        return result

    def test_default_load_and_agents_json(self):
        template = json.loads((SKILL_ROOT / "config" / "agents.default.json").read_text(encoding="utf-8"))
        self.assertEqual(controller.load_agent_specs(), template["agents"])
        result, payload = self.run_cli("agents", "--json")
        self.assertEqual(result.stderr, "")
        self.assertEqual(payload["version"], 1)
        self.assertEqual(payload["config_path"], str(self.config_path))
        self.assertFalse(payload["config_exists"])
        self.assertEqual(payload["agents"], template["agents"])
        self.assertEqual(len(payload["agents"]), 6)
        self.assertFalse(payload["agents"]["deepseek-harness"]["enabled"])
        self.assertFalse(payload["agents"]["antigravity"]["enabled"])
        self.assertFalse(self.config_path.exists())
        loaded = controller.load_agent_specs()
        loaded["codex"]["cli"].append("changed")
        self.assertEqual(controller.load_agent_specs(), template["agents"])

    def test_default_home_path_and_environment_override(self):
        with mock.patch.dict(os.environ):
            os.environ.pop("REX_SUPERAGENT_CONFIG")
            expected = self.root / ".rex-superagent" / "agents.json"
            self.assertEqual(controller.agent_config_path(), str(expected))
            result = self.run_command("init-config", "--json")
            self.assertEqual(result, {"status": "created", "path": str(expected)})
        self.assertEqual(controller.agent_config_path(), str(self.config_path))
        with mock.patch.dict(os.environ, {"REX_SUPERAGENT_CONFIG": "~/custom/agents.json"}):
            self.assertEqual(controller.agent_config_path(), str(self.root / "custom" / "agents.json"))

    def test_partial_overrides_merge_and_managed_labels(self):
        overrides = {
            "enabled": False,
            "role": "用户指定的复杂重构",
            "avoid": "用户禁止的任务",
            "default_model": "custom/model",
            "prefix": "Custom.+",
        }
        self.write_config({"codex": overrides})
        specs = controller.load_agent_specs()
        self.assertEqual(specs["codex"], {**controller.DEFAULT_AGENT_SPECS["codex"], **overrides})
        self.assertEqual(specs["pi"], controller.DEFAULT_AGENT_SPECS["pi"])
        self.assertEqual(specs["codex"]["cli"], controller.DEFAULT_AGENT_SPECS["codex"]["cli"])
        _, payload = self.run_cli("agents", "--json")
        self.assertTrue(payload["config_exists"])
        self.assertEqual(payload["agents"], specs)
        self.assertEqual(controller.format_managed_label("codex", "  Refactor  ", None), "Custom.+ - Refactor")
        self.assertEqual(controller.format_managed_label("codex", None, "Custom.+ - Explicit"), "Custom.+ - Explicit")
        self.assertTrue(controller.is_managed_name("codex", "Custom.+ - Refactor", "shell"))
        self.assertTrue(controller.is_managed_name("codex", "Work", "Custom.+ - Refactor"))
        self.assertFalse(controller.is_managed_name("codex", "Cdx - Refactor", "shell"))
        self.assertFalse(controller.is_managed_name("codex", "CustomZZ - Refactor", "shell"))
        self.assertFalse(controller.is_managed_name("codex", "Custom.+ - ", None))
        self.assertFalse(controller.is_managed_name(None, "Custom.+ - Refactor", None))
        with self.assertRaises(ValueError):
            controller.format_managed_label("codex", None, "Cdx - OldPrefix")
        with mock.patch.object(controller, "resolve_or_create_session") as session_lookup:
            with self.assertRaisesRegex(RuntimeError, "disabled.*agents.json.*--allow-disabled"):
                self.spawn()
            session_lookup.assert_not_called()
        result = self.spawn("codex", "--allow-disabled")
        self.assertEqual(result["label"], "Custom.+ - Config Test")
        self.assertEqual(result["model"], "custom/model")

    def test_spawn_cli_model_and_yolo_overrides(self):
        self.write_config({"codex": {
            "cli": ["custom codex", "--custom", "value with spaces"],
            "yolo_cli": ["custom codex", "--unsafe-custom"],
            "model_flag": "--custom-model",
            "default_model": "configured model",
        }})
        result = self.spawn()
        self.assertEqual(shlex.split(result["command"]), ["custom codex", "--custom", "value with spaces", "--custom-model", "configured model"])
        self.assertEqual(result["model"], "configured model")
        result = self.spawn("codex", "--model", "explicit model")
        self.assertEqual(shlex.split(result["command"])[-2:], ["--custom-model", "explicit model"])
        self.assertEqual(result["model"], "explicit model")
        result = self.spawn("codex", "--yolo")
        self.assertEqual(shlex.split(result["command"]), ["custom codex", "--unsafe-custom", "--custom-model", "configured model"])
        self.write_config({"codex": {"default_model": None}})
        result = self.spawn()
        self.assertEqual(shlex.split(result["command"]), controller.DEFAULT_AGENT_SPECS["codex"]["cli"])
        self.assertEqual(result["model"], "default")
        with self.assertRaisesRegex(ValueError, "--yolo is not supported"):
            self.spawn("pi", "--yolo")

    def test_disabled_agents_and_legacy_overrides(self):
        for agent, flag in (("deepseek-harness", "--allow-dsh"), ("antigravity", "--allow-antigravity")):
            with self.subTest(agent=agent):
                with self.assertRaisesRegex(RuntimeError, flag):
                    self.spawn(agent)
                self.assertEqual(self.spawn(agent, flag)["agent_type"], agent)
                self.assertEqual(self.spawn(agent, "--allow-disabled")["agent_type"], agent)
                self.write_config({agent: {"enabled": True}})
                self.assertEqual(self.spawn(agent)["agent_type"], agent)
                self.write_config({})
        self.write_config({"opencode": {"enabled": False}})
        with self.assertRaisesRegex(RuntimeError, "--allow-disabled"):
            self.spawn("opencode", "--allow-dsh", "--allow-antigravity")
        self.assertEqual(self.spawn("opencode", "--allow-disabled")["agent_type"], "opencode")
        self.assertEqual(controller.normalize_agent("dsh"), "deepseek-harness")
        self.assertEqual(controller.normalize_agent("claude"), "claude-code")

    def test_complete_custom_agent(self):
        spec = copy.deepcopy(controller.DEFAULT_AGENT_SPECS["opencode"])
        spec.update({"prefix": "Extra", "cli": ["extra-agent"], "enabled": False})
        self.write_config({"extra-agent": spec})
        self.assertEqual(controller.load_agent_specs()["extra-agent"], spec)
        self.assertEqual(controller.normalize_agent("extra-agent"), "extra-agent")
        self.assertTrue(controller.is_managed_name("extra-agent", "Extra - Task", None))
        with self.assertRaisesRegex(RuntimeError, "--allow-disabled"):
            self.spawn("extra-agent")
        self.assertEqual(self.spawn("extra-agent", "--allow-disabled")["command"], "extra-agent")

    def test_spawn_defaults_to_visible_window_and_requires_detached_flag_for_background(self):
        args = controller.build_parser().parse_args([
            "spawn", "--agent", "codex", "--cwd", str(self.root), "--topic", "Visible Tab", "--json",
        ])
        output = io.StringIO()
        with mock.patch.object(controller, "resolve_or_create_session", return_value={"session_id": "session:test", "source": "explicit"}), \
                mock.patch.object(controller, "run_rex_json", return_value={"window_id": "window:test", "block_ids": ["block:test"]}) as rex_call, \
                mock.patch.object(controller, "send_prompt_to_block") as send_prompt, \
                mock.patch.object(controller, "record_block_event_safe"), \
                mock.patch.object(controller.time, "sleep"), \
                contextlib.redirect_stdout(output):
            self.assertEqual(controller.cmd_spawn(args), 0)
        result = json.loads(output.getvalue())
        self.assertEqual(result["placement"], "placed")
        self.assertEqual(result["window_id"], "window:test")
        self.assertEqual(rex_call.call_args[0][0][:3], ["window", "new", "-s"])
        send_prompt.assert_called_once()

    def test_init_config_preserves_existing_until_force(self):
        _, created = self.run_cli("init-config", "--json")
        self.assertEqual(created, {"status": "created", "path": str(self.config_path)})
        original = b'{"version":1,"agents":{"codex":{"role":"custom"}}}\n'
        self.config_path.write_bytes(original)
        _, skipped = self.run_cli("init-config", "--json")
        self.assertEqual(skipped["status"], "skipped")
        self.assertEqual(self.config_path.read_bytes(), original)
        _, reset = self.run_cli("init-config", "--force", "--json")
        self.assertEqual(reset["status"], "created")
        self.assertEqual(json.loads(self.config_path.read_text()), controller.DEFAULT_AGENT_CONFIG)
        other_path = self.root / "other" / "agents.json"
        _, explicit = self.run_cli("init-config", "--path", str(other_path), "--json")
        self.assertEqual(explicit, {"status": "created", "path": str(other_path)})

    def test_invalid_config_warns_falls_back_and_preserves_bytes(self):
        invalid_contents = [
            b"{broken json", b"\xff", b"[]", b"null", b'{}',
            b'{"version":2,"agents":{}}', b'{"version":true,"agents":{}}',
            b'{"agents":[]}', b'{"agents":{"codex":null}}',
            b'{"agents":{"codex":{"enabled":"false"}}}',
            b'{"agents":{"codex":{"prefix":""}}}',
            b'{"agents":{"codex":{"role":[]}}}',
            b'{"agents":{"codex":{"avoid":null}}}',
            b'{"agents":{"codex":{"cli":"codex"}}}',
            b'{"agents":{"codex":{"cli":[]}}}',
            b'{"agents":{"codex":{"cli":["codex",2]}}}',
            b'{"agents":{"codex":{"yolo_cli":false}}}',
            b'{"agents":{"codex":{"model_flag":null}}}',
            b'{"agents":{"codex":{"default_model":42}}}',
        ]
        self.config_path.parent.mkdir(parents=True)
        for original in invalid_contents:
            with self.subTest(content=original):
                self.config_path.write_bytes(original)
                warnings = io.StringIO()
                with contextlib.redirect_stderr(warnings):
                    self.assertEqual(controller.load_agent_specs(), controller.DEFAULT_AGENT_SPECS)
                self.assertIn("Warning:", warnings.getvalue())
                self.assertIn(str(self.config_path), warnings.getvalue())
                self.assertIn("falling back to defaults", warnings.getvalue())
                self.assertEqual(self.config_path.read_bytes(), original)
        result, payload = self.run_cli("agents", "--json")
        self.assertIn("Warning:", result.stderr)
        self.assertEqual(payload["agents"], controller.DEFAULT_AGENT_SPECS)
        self.assertTrue(payload["config_exists"])
        _, skipped = self.run_cli("init-config", "--json")
        self.assertEqual(skipped["status"], "skipped")
        self.assertEqual(self.config_path.read_bytes(), invalid_contents[-1])

    def test_unreadable_config_falls_back_without_writes(self):
        self.config_path.mkdir(parents=True)
        warnings = io.StringIO()
        with contextlib.redirect_stderr(warnings):
            self.assertEqual(controller.load_agent_specs(), controller.DEFAULT_AGENT_SPECS)
        self.assertIn("Warning:", warnings.getvalue())
        self.assertTrue(self.config_path.is_dir())

    def test_agents_markdown_default_output_and_skill_guidance(self):
        result = subprocess.run(
            [sys.executable, str(SCRIPT_PATH), "agents"],
            capture_output=True,
            text=True,
            check=True,
        )
        self.assertEqual(result.stderr, "")
        md = result.stdout
        self.assertIn("# Effective Agents\n", md)
        self.assertIn(f"- **Config**: `{self.config_path}` (missing; using bundled defaults)", md)
        self.assertIn("- **Summary**: 4 enabled, 2 disabled (6 total)", md)
        self.assertNotIn("## Overview", md)
        self.assertIn("## Enabled Agents", md)
        self.assertIn("## Disabled Agents", md)
        self.assertIn("### codex (prefix: Cdx)", md)
        self.assertIn("- **Model**: default (flag: `-m`)", md)
        self.assertIn("- **YOLO**: `codex --yolo`", md)
        enabled_pos = md.index("## Enabled Agents")
        disabled_pos = md.index("## Disabled Agents")
        self.assertLess(enabled_pos, md.index("### opencode (prefix: OC)"))
        self.assertLess(md.index("### opencode (prefix: OC)"), disabled_pos)
        self.assertLess(disabled_pos, md.index("### deepseek-harness (prefix: DSH)"))

        self.write_config({
            "codex": {
                "default_model": "gpt-5.4",
                "prefix": "Cdx+1",
                "role": "Line1\nLine2",
            },
            "deepseek-harness": {"enabled": True},
            "antigravity": {"enabled": True},
        })
        loaded = subprocess.run(
            [sys.executable, str(SCRIPT_PATH), "agents"],
            capture_output=True,
            text=True,
            check=True,
        )
        loaded_md = loaded.stdout
        self.assertIn(f"- **Config**: `{self.config_path}` (loaded)", loaded_md)
        self.assertIn("- **Summary**: 6 enabled, 0 disabled (6 total)", loaded_md)
        self.assertNotIn("## Disabled Agents", loaded_md)
        self.assertIn("### codex (prefix: Cdx+1)", loaded_md)
        self.assertIn("- **Model**: `gpt-5.4` (flag: `-m`)", loaded_md)
        self.assertIn("- **Role**: Line1 Line2", loaded_md)

        skill_text = (SKILL_ROOT / "SKILL.md").read_text(encoding="utf-8")
        self.assertNotIn("agents --json", skill_text)
        self.assertIn("run `agents`", skill_text)

    def test_record_block_event_conversation_id_precedence(self):
        reg_path = self.root / "state" / "registry.json"
        with mock.patch.dict(os.environ, {
            "REX_SUPERAGENT_REGISTRY": str(reg_path),
            "OPENCODE_SESSION_ID": "ses_opencode_1",
        }, clear=False):
            os.environ.pop("REX_SUPERAGENT_CONVERSATION_ID", None)
            os.environ.pop("ANTIGRAVITY_CONVERSATION_ID", None)
            os.environ.pop("DSH_SESSION_ID", None)
            rec = controller.record_block_event("block:oc", last_action="spawn", agent_type="codex")
            self.assertEqual(rec["conversation_id"], "ses_opencode_1")

            with mock.patch.dict(os.environ, {"DSH_SESSION_ID": "dsh_session_1"}):
                rec = controller.record_block_event("block:dsh", last_action="spawn", agent_type="codex")
                self.assertEqual(rec["conversation_id"], "dsh_session_1")

            with mock.patch.dict(os.environ, {"ANTIGRAVITY_CONVERSATION_ID": "conv_ag_1"}):
                os.environ.pop("DSH_SESSION_ID", None)
                rec = controller.record_block_event("block:ag", last_action="spawn", agent_type="codex")
                self.assertEqual(rec["conversation_id"], "conv_ag_1")

            with mock.patch.dict(os.environ, {
                "ANTIGRAVITY_CONVERSATION_ID": "conv_ag_1",
                "REX_SUPERAGENT_CONVERSATION_ID": "conv_generic_1",
            }):
                rec = controller.record_block_event("block:gen", last_action="spawn", agent_type="codex")
                self.assertEqual(rec["conversation_id"], "conv_generic_1")
                rec_explicit = controller.record_block_event(
                    "block:exp", last_action="spawn", agent_type="codex", conv_id="conv_explicit"
                )
                self.assertEqual(rec_explicit["conversation_id"], "conv_explicit")

            for env_key in controller.CONV_ID_ENV_VARS:
                os.environ.pop(env_key, None)
            with mock.patch.dict(os.environ, {"CODEX_THREAD_ID": "codex_thread_1"}):
                self.assertEqual(controller.resolve_effective_conv_id(), "codex_thread_1")
            with mock.patch.dict(os.environ, {
                "CODEX_THREAD_ID": "codex_thread_1",
                "CLAUDE_SESSION_ID": "claude_ses_1",
            }):
                self.assertEqual(controller.resolve_effective_conv_id(), "claude_ses_1")
            with mock.patch.dict(os.environ, {
                "CLAUDE_SESSION_ID": "claude_ses_1",
                "BOTMUX_CONVERSATION_ID": "botmux_conv_1",
            }):
                self.assertEqual(controller.resolve_effective_conv_id(), "botmux_conv_1")
            with mock.patch.dict(os.environ, {
                "BOTMUX_CONVERSATION_ID": "botmux_conv_1",
                "BOTMUX_SESSION_ID": "botmux_ses_1",
            }):
                self.assertEqual(controller.resolve_effective_conv_id(), "botmux_ses_1")

    def test_skill_frontmatter_parses_cleanly(self):
        skill_path = SKILL_ROOT / "SKILL.md"
        text = skill_path.read_text(encoding="utf-8")
        match = re.match(r"^---\n(.*?)\n---\n", text, re.S)
        self.assertIsNotNone(match, "SKILL.md must start with YAML frontmatter")
        frontmatter = match.group(1)
        fields = {}
        for line in frontmatter.splitlines():
            key, sep, raw_val = line.partition(":")
            self.assertEqual(sep, ":", f"Expected key: value in frontmatter line: {line!r}")
            val = raw_val.strip()
            if val.startswith('"') or val.startswith("'"):
                self.assertGreaterEqual(len(val), 2)
                self.assertEqual(val[0], val[-1], f"Unbalanced quotes in frontmatter value: {line!r}")
                inner = val[1:-1]
                # Ensure no unescaped quote of the same kind closes the scalar prematurely
                if val[0] == '"':
                    self.assertIsNone(
                        re.search(r'(?<!\\)"', inner),
                        f"Unescaped inner double quote in frontmatter value: {line!r}",
                    )
                val = inner
            fields[key.strip()] = val
        self.assertEqual(fields.get("name"), "rex-superagent")
        self.assertTrue(fields.get("description"))
        ruby_bin = shutil.which("ruby")
        if ruby_bin:
            proc = subprocess.run(
                [
                    ruby_bin,
                    "-E",
                    "UTF-8",
                    "-ryaml",
                    "-e",
                    (
                        "t = File.read(ARGV[0], encoding: 'UTF-8'); "
                        "fm = t[/\\A---\\n(.*?)\\n---\\n/m, 1]; "
                        "d = YAML.safe_load(fm); "
                        "raise 'missing name' unless d['name'] == 'rex-superagent'; "
                        "raise 'missing desc' if d['description'].to_s.empty?"
                    ),
                    str(skill_path),
                ],
                capture_output=True,
                text=True,
            )
            self.assertEqual(proc.returncode, 0, proc.stderr or proc.stdout)


    def test_spawn_preseeds_host_theme_from_cache(self):
        theme_path = self.root / "state" / "host-theme.json"
        theme_path.parent.mkdir(parents=True, exist_ok=True)
        theme_payload = {
            "scheme": "light",
            "foreground": "#4f3829",
            "background": "#f9f5d7",
            "cursor": "#c35e0a",
            "palette": [f"{i}=#112233" for i in range(16)],
        }
        theme_path.write_text(json.dumps({
            "version": 1,
            "default": {**theme_payload, "background": "#ffffff"},
            "hosts": {"opencode": {**theme_payload, "background": "#fbf1c7"}},
            "conversations": {"conv-123": theme_payload},
        }), encoding="utf-8")
        with mock.patch.dict(os.environ, {"REX_SUPERAGENT_THEME_PATH": str(theme_path)}):
            args = controller.build_parser().parse_args([
                "spawn", "--agent", "codex", "--cwd", str(self.root), "--topic", "Theme Preseed", "--conv-id", "conv-123", "--detached", "--json",
            ])
            output = io.StringIO()
            with mock.patch.object(controller, "resolve_or_create_session", return_value={"session_id": "session:test", "source": "explicit"}), \
                    mock.patch.object(controller, "run_rex_json", return_value={"block_id": "block:test"}) as rex_call, \
                    mock.patch.object(controller, "record_block_event_safe"), \
                    contextlib.redirect_stdout(output):
                self.assertEqual(controller.cmd_spawn(args), 0)
            payload = json.loads(rex_call.call_args[0][0][-1])
            self.assertEqual(payload["options"]["theme"]["background"], "#f9f5d7")
            self.assertEqual(len(payload["options"]["theme"]["palette"]), 16)

    def test_resolve_spawn_theme_supports_dsh_key_and_legacy_alias(self):
        theme_path = self.root / "state" / "host-theme.json"
        theme_path.parent.mkdir(parents=True, exist_ok=True)
        base = {
            "scheme": "light",
            "foreground": "#1d1f21",
            "background": "#ffffff",
            "palette": [f"{i}=#112233" for i in range(16)],
        }
        theme_path.write_text(json.dumps({
            "version": 1,
            "default": {**base, "background": "#dddddd"},
            "hosts": {
                "dsh": {**base, "background": "#eef1f5"},
                "deepseek-harness": {**base, "background": "#cccccc"},
            },
        }), encoding="utf-8")
        with mock.patch.dict(os.environ, {"REX_SUPERAGENT_THEME_PATH": str(theme_path), "DSH_SESSION_ID": "dsh-sess-1"}, clear=False):
            resolved = controller.resolve_spawn_theme()
            self.assertEqual(resolved["background"], "#eef1f5")

        theme_path.write_text(json.dumps({
            "version": 1,
            "default": {**base, "background": "#dddddd"},
            "hosts": {
                "deepseek-harness": {**base, "background": "#cccccc"},
            },
        }), encoding="utf-8")
        with mock.patch.dict(os.environ, {"REX_SUPERAGENT_THEME_PATH": str(theme_path), "DSH_SESSION_ID": "dsh-sess-2"}, clear=False):
            resolved = controller.resolve_spawn_theme()
            self.assertEqual(resolved["background"], "#cccccc")

    def test_stop_close_forwards_session_and_marks_registry_closed(self):
        reg_path = self.root / "state" / "registry.json"
        snap_dir = self.root / "state" / "snapshots"
        args = controller.build_parser().parse_args([
            "stop", "block:done-1", "--session", "session:s1", "--close", "--json",
        ])
        details = {
            "block_id": "block:done-1",
            "session_id": "session:s1",
            "window_id": None,
            "window_label": None,
            "block_label": "OC - DoneTask",
            "agent_type": "opencode",
            "managed": True,
            "cwd": str(self.root),
            "status": "idle",
        }
        output = io.StringIO()
        with mock.patch.dict(os.environ, {
            "REX_SUPERAGENT_REGISTRY": str(reg_path),
            "REX_SUPERAGENT_SNAPSHOTS_DIR": str(snap_dir),
        }):
            controller.record_block_event(
                "block:done-1",
                last_action="spawn",
                session_id="session:s1",
                label="OC - DoneTask",
                topic="DoneTask",
                agent_type="opencode",
                cwd=str(self.root),
                model="default",
                conv_id="conv-snap",
                agent_session_id="ses_snaptest1234567890abcd",
            )
            def fake_rex_json(cmd, **kwargs):
                if "size" in cmd:
                    return {"columns": 100, "rows": 32}
                if "format" in cmd:
                    return {"content": "\x1b[32mhello snapshot\x1b[0m\n"}
                if "program_resume_records" in cmd:
                    return {"records": []}
                return {}
            def fake_rex(cmd, **kwargs):
                if cmd[0] == "capture":
                    return subprocess.CompletedProcess(cmd, 0, "hello snapshot\n", "")
                return subprocess.CompletedProcess(cmd, 0, "", "")
            with mock.patch.object(controller, "get_block_details", return_value=details) as get_details, \
                    mock.patch.object(controller, "run_rex_json", side_effect=fake_rex_json), \
                    mock.patch.object(controller, "run_rex", side_effect=fake_rex) as run_rex, \
                    contextlib.redirect_stdout(output):
                self.assertEqual(controller.cmd_stop(args), 0)
            get_details.assert_called_once_with("block:done-1", session_id="session:s1", capture_lines=5)
            self.assertTrue(any(call.args[0] == ["block", "close", "-s", "session:s1", "block:done-1"] for call in run_rex.call_args_list))
            res = json.loads(output.getvalue())
            self.assertEqual(res["action"], "closed")
            self.assertEqual(res["succeeded"], ["block:done-1"])
            self.assertEqual(res["errors"], [])
            snap_meta = res["snapshots"]["block:done-1"]
            self.assertEqual(snap_meta["resume_mode"], "native")
            self.assertEqual(snap_meta["agent_session_id"], "ses_snaptest1234567890abcd")
            snap_file = Path(snap_meta["snapshot_file"])
            self.assertTrue(snap_file.is_file())
            snap_data = json.loads(snap_file.read_text(encoding="utf-8"))
            self.assertEqual(snap_data["resume_command"], ["opencode", "-s", "ses_snaptest1234567890abcd"])
            self.assertIn("hello snapshot", snap_data["terminal"]["vt"])

            # Now test cmd_restore from the saved snapshot while running under a DIFFERENT active conversation env
            restore_args = controller.build_parser().parse_args([
                "restore", "block:done-1", "--json",
            ])
            restore_out = io.StringIO()
            def fake_restore_rex_json(cmd, **kwargs):
                if cmd[:2] == ["session", "inspect"]:
                    return {"session_id": "session:s1", "windows": []}
                if cmd[:3] == ["api", "call", "session.new_block"]:
                    payload = json.loads(cmd[3])
                    self.assertEqual(payload["label"], "OC - DoneTask")
                    self.assertEqual(payload["options"]["cwd"], str(self.root))
                    self.assertIn("opencode -s ses_snaptest1234567890abcd", payload["options"]["initial_input"])
                    return {"block_id": "block:restored-2"}
                return {}
            with mock.patch.dict(os.environ, {"OPENCODE_SESSION_ID": "conv-current-unrelated"}), \
                    mock.patch.object(controller, "run_rex_json", side_effect=fake_restore_rex_json), \
                    contextlib.redirect_stdout(restore_out):
                self.assertEqual(controller.cmd_restore(restore_args), 0)
            restored = json.loads(restore_out.getvalue())
            self.assertEqual(restored["restored"], True)
            self.assertEqual(restored["source_block_id"], "block:done-1")
            self.assertEqual(restored["block_id"], "block:restored-2")
            self.assertEqual(restored["resume_mode"], "native")
            reg_after = json.loads(reg_path.read_text(encoding="utf-8"))
            self.assertEqual(reg_after["blocks"]["block:restored-2"]["restored_from"], "block:done-1")
            self.assertEqual(reg_after["blocks"]["block:done-1"]["restored_to"], "block:restored-2")
            self.assertEqual(reg_after["blocks"]["block:restored-2"]["status_hint"], "restoring")
            self.assertEqual(reg_after["blocks"]["block:restored-2"]["conversation_id"], "conv-snap")
            self.assertEqual(reg_after["blocks"]["block:done-1"]["conversation_id"], "conv-snap")
            self.assertEqual(
                reg_after["blocks"]["block:restored-2"]["created_at"],
                reg_after["blocks"]["block:done-1"]["created_at"],
            )
            self.assertEqual(
                reg_after["blocks"]["block:restored-2"]["updated_at"],
                reg_after["blocks"]["block:done-1"]["updated_at"],
            )

            # Re-restoring the same source block while block:restored-2 is still alive must reuse it (no duplicate spawn)
            dup_out = io.StringIO()
            spawn_calls = []
            def fail_if_spawn(cmd, **kwargs):
                spawn_calls.append(cmd)
                raise AssertionError(f"Should not spawn duplicate block: {cmd}")
            with mock.patch.object(controller, "get_block_details", return_value={
                "block_id": "block:restored-2",
                "session_id": "session:s1",
                "block_label": "OC - DoneTask",
                "agent_type": "opencode",
                "cwd": str(self.root),
                "placement": "detached",
            }), mock.patch.object(controller, "run_rex_json", side_effect=fail_if_spawn), \
                    contextlib.redirect_stdout(dup_out):
                self.assertEqual(controller.cmd_restore(restore_args), 0)
            dup_res = json.loads(dup_out.getvalue())
            self.assertEqual(dup_res["reused"], True)
            self.assertEqual(dup_res["block_id"], "block:restored-2")
            self.assertEqual(spawn_calls, [])

            # Restoring a historical task with empty conversation_id must keep it empty (never attach to current env conv)
            orphan_snap = snap_dir / "block_orphan-1.json"
            orphan_snap.write_text(json.dumps({
                "version": 1,
                "block_id": "block:orphan-1",
                "session_id": "session:s1",
                "label": "OC - OrphanTask",
                "topic": "OrphanTask",
                "agent_type": "opencode",
                "cwd": str(self.root),
                "conversation_id": "",
                "agent_session_id": "ses_orphan1234567890abcdef",
                "resume_command": ["opencode", "-s", "ses_orphan1234567890abcdef"],
            }), encoding="utf-8")
            controller.record_block_event(
                "block:orphan-1",
                last_action="close",
                session_id="session:s1",
                label="OC - OrphanTask",
                agent_type="opencode",
                cwd=str(self.root),
                conv_id_override="",
                snapshot_file=str(orphan_snap),
                closed=True,
            )
            orphan_args = controller.build_parser().parse_args(["restore", "block:orphan-1", "--json"])
            orphan_out = io.StringIO()
            with mock.patch.dict(os.environ, {"OPENCODE_SESSION_ID": "conv-current-unrelated"}), \
                    mock.patch.object(controller, "run_rex_json", side_effect=lambda cmd, **kw: (
                        {"session_id": "session:s1", "windows": []} if cmd[:2] == ["session", "inspect"]
                        else {"block_id": "block:orphan-restored"}
                    )), \
                    contextlib.redirect_stdout(orphan_out):
                self.assertEqual(controller.cmd_restore(orphan_args), 0)
            reg_orphan = json.loads(reg_path.read_text(encoding="utf-8"))
            self.assertEqual(reg_orphan["blocks"]["block:orphan-restored"]["conversation_id"], "")
            self.assertEqual(reg_orphan["blocks"]["block:orphan-1"]["conversation_id"], "")

    def test_spawn_attaches_native_session_id_for_supported_agents(self):
        for agent, flag in [("opencode", "-s"), ("claude-code", "--session-id"), ("pi", "--session-id")]:
            res = self.spawn(agent=agent)
            self.assertTrue(res.get("agent_session_id"))
            self.assertIn(f"{flag} {res['agent_session_id']}", res["command"])

    def test_build_resume_cli_parts_for_codex_and_others(self):
        specs = controller.load_agent_specs()
        cdx = controller.build_resume_cli_parts("codex", specs["codex"], agent_session_id="01a2658f-e323-75a3-9fa1-b87d49a29c27", model="gpt-5")
        self.assertEqual(cdx[:2], ["codex", "resume"])
        self.assertEqual(cdx[-1], "01a2658f-e323-75a3-9fa1-b87d49a29c27")
        self.assertIn("-m", cdx)
        cc = controller.build_resume_cli_parts("claude-code", specs["claude-code"], agent_session_id="uuid-123")
        self.assertEqual(cc[-2:], ["--resume", "uuid-123"])


class EventBusAndWatchTests(unittest.TestCase):
    def setUp(self):
        self.temp_dir = tempfile.TemporaryDirectory(prefix="rex-event-bus-")
        self.addCleanup(self.temp_dir.cleanup)
        self.root = Path(self.temp_dir.name)
        self.reg_path = self.root / "state" / "registry.json"
        self.env_patch = mock.patch.dict(os.environ, {
            "REX_SUPERAGENT_REGISTRY": str(self.reg_path),
            "REX_SUPERAGENT_CONVERSATION_ID": "conv-bus-1",
            "REX_SUPERAGENT_NO_DAEMON": "1",
            "HOME": str(self.root),
        })
        self.env_patch.start()
        self.addCleanup(self.env_patch.stop)

    def _run_ctl(self, *args):
        parsed = controller.build_parser().parse_args(list(args))
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            rc = parsed.func(parsed)
        return rc, json.loads(out.getvalue())

    def test_completion_contract_includes_notify_when_block_given(self):
        done = str(self.root / ".tmp" / "done.json")
        plain = controller.attach_completion_contract("Do work", done)
        self.assertIn(done, plain)
        self.assertNotIn("notify --block", plain)

        with_block = controller.attach_completion_contract("Do work", done, block_id="block:abc")
        self.assertIn(done, with_block)
        self.assertIn("notify --block block:abc --event done", with_block)

    def test_send_increments_generation_and_clears_stale_done_file(self):
        old_done = self.root / "old.done.json"
        old_done.write_text('{"ok":true}', encoding="utf-8")
        controller.record_block_event(
            "block:reuse",
            last_action="spawn",
            session_id="ses:1",
            label="Cdx - Reuse",
            agent_type="codex",
            cwd=str(self.root),
            task_text="first task",
            done_file=str(old_done),
        )
        reg1 = controller._load_registry()["blocks"]["block:reuse"]
        self.assertEqual(reg1["task_generation"], 1)
        self.assertTrue(reg1["done_detected"])

        details = {
            "block_id": "block:reuse",
            "session_id": "ses:1",
            "window_id": None,
            "window_label": "Cdx - Reuse",
            "block_label": "Cdx - Reuse",
            "agent_type": "codex",
            "managed": True,
            "cwd": str(self.root),
            "status": "idle",
        }
        with mock.patch.object(controller, "get_block_details", return_value=details), \
                mock.patch.object(controller, "send_prompt_to_block", return_value=None):
            rc, out = self._run_ctl("send", "block:reuse", "--task", "second task without done-file", "--json")
        self.assertEqual(rc, 0)
        self.assertTrue(out["task_sent"])
        reg2 = controller._load_registry()["blocks"]["block:reuse"]
        self.assertEqual(reg2["task_generation"], 2)
        self.assertNotIn("done_file", reg2)
        self.assertFalse(reg2["done_detected"])

    def test_await_conv_handles_concurrent_blocks_and_never_drops_gap_events(self):
        done_a = self.root / "a.done.json"
        done_b = self.root / "b.done.json"
        controller.record_block_event(
            "block:a", last_action="spawn", session_id="ses:1", label="Cdx - A",
            agent_type="codex", cwd=str(self.root), task_text="Task A", done_file=str(done_a),
        )
        controller.record_block_event(
            "block:b", last_action="spawn", session_id="ses:1", label="OC - B",
            agent_type="opencode", cwd=str(self.root), task_text="Task B", done_file=str(done_b),
        )

        # A finishes first while B is still busy
        poll_count = {"n": 0}
        def fake_details(bid, **kw):
            poll_count["n"] += 1
            if bid == "block:a" and poll_count["n"] >= 1:
                done_a.write_text('{"task":"A"}', encoding="utf-8")
            return {
                "block_id": bid, "session_id": "ses:1", "agent_type": "codex" if bid == "block:a" else "opencode",
                "status": "busy", "child_pids": [1234], "tail_preview": ["working..."],
            }

        with mock.patch.object(controller, "get_block_details", side_effect=fake_details), \
                mock.patch.object(controller.time, "sleep"):
            rc, res1 = self._run_ctl("await", "--conv", "--interval", "0.01", "--no-ack", "--json")
        self.assertEqual(rc, 0)
        self.assertEqual(res1["status"], "events")
        self.assertEqual(len(res1["events"]), 1)
        self.assertEqual(res1["events"][0]["block_id"], "block:a")
        self.assertEqual(res1["still_running"], ["block:b"])

        # Because --no-ack was used, events --unacked still shows seq 1; ack it explicitly
        _, ev_list = self._run_ctl("events", "--unacked", "--json")
        self.assertEqual(len(ev_list["events"]), 1)
        seq_a = ev_list["events"][0]["seq"]
        self._run_ctl("ack", "--seq", str(seq_a), "--json")

        # Simulate B finishing during a gap when NO watcher/await was running
        done_b.write_text('{"task":"B"}', encoding="utf-8")

        def fake_details_b(bid, **kw):
            return {
                "block_id": bid, "session_id": "ses:1", "agent_type": "opencode",
                "status": "idle", "child_pids": [], "tail_preview": ["done"],
            }

        with mock.patch.object(controller, "get_block_details", side_effect=fake_details_b), \
                mock.patch.object(controller.time, "sleep"):
            rc2, res2 = self._run_ctl("await", "--conv", "--interval", "0.01", "--json")
        self.assertEqual(rc2, 0)
        self.assertEqual(res2["events"][0]["block_id"], "block:b")
        self.assertEqual(res2["events"][0]["done_payload"], {"task": "B"})
        self.assertEqual(res2["still_running"], [])

        # Subsequent await returns all_done immediately
        rc3, res3 = self._run_ctl("await", "--conv", "--json")
        self.assertEqual(rc3, 0)
        self.assertEqual(res3["status"], "all_done")
        self.assertEqual(res3["orchestration"]["next_action"], "idle")

    def test_waiting_approval_then_approve_with_await_resumes_to_completion(self):
        done_file = self.root / "app.done.json"
        controller.record_block_event(
            "block:app", last_action="spawn", session_id="ses:1", label="CC - App",
            agent_type="claude-code", cwd=str(self.root), task_text="Need approval", done_file=str(done_file),
        )
        approval_state = {
            "block_id": "block:app", "session_id": "ses:1", "window_id": None, "window_label": "CC - App",
            "block_label": "CC - App", "agent_type": "claude-code", "managed": True, "cwd": str(self.root),
            "status": "waiting_approval", "child_pids": [], "tail_preview": ["Trust directory? [Enter]"],
        }
        with mock.patch.object(controller, "get_block_details", return_value=approval_state), \
                mock.patch.object(controller.time, "sleep"):
            rc, res = self._run_ctl("await", "--conv", "--interval", "0.01", "--json")
        self.assertEqual(rc, 0)
        self.assertEqual(res["events"][0]["event"], "waiting_approval")

        # Now approve --await in one step; on the 2nd scan the subagent writes done_file
        scans = {"count": 0}
        def after_approve_details(bid, **kw):
            scans["count"] += 1
            if scans["count"] == 1:
                return approval_state  # capture_lines=15 inside cmd_approve
            if scans["count"] >= 3:
                done_file.write_text('"approved_and_finished"', encoding="utf-8")
            return {**approval_state, "status": "busy", "tail_preview": ["Running..."]}

        with mock.patch.object(controller, "get_block_details", side_effect=after_approve_details), \
                mock.patch.object(controller, "run_rex") as mock_rex, \
                mock.patch.object(controller.time, "sleep"):
            rc2, app_out = self._run_ctl("approve", "block:app", "--await", "--json")
        self.assertEqual(rc2, 0)
        self.assertTrue(app_out["approved"])
        self.assertEqual(app_out["events"][0]["event"], "completed")
        self.assertEqual(app_out["events"][0]["done_payload"], "approved_and_finished")
        mock_rex.assert_called_once()

    def test_stall_detection_fires_only_when_silent_without_children(self):
        done_file = self.root / "stall.done.json"
        controller.record_block_event(
            "block:stall", last_action="spawn", session_id="ses:1", label="Cdx - Stall",
            agent_type="codex", cwd=str(self.root), task_text="Hang task", done_file=str(done_file),
        )
        silent_busy = {
            "block_id": "block:stall", "session_id": "ses:1", "agent_type": "codex",
            "status": "busy", "child_pids": [], "tail_preview": ["frozen output"],
        }
        with mock.patch.object(controller, "get_block_details", return_value=silent_busy):
            # Initial poll records last_output_sig and last_activity_ms
            evs1, active1, _ = controller.poll_scope_once("conv-bus-1", stall_timeout=0.05)
            self.assertEqual(evs1, [])
            self.assertEqual(active1, ["block:stall"])
            import time as _time
            _time.sleep(0.08)
            evs2, _, _ = controller.poll_scope_once("conv-bus-1", stall_timeout=0.05)
        self.assertEqual(len(evs2), 1)
        self.assertEqual(evs2[0]["event"], "stalled")
        self.assertEqual(evs2[0]["reason"], "stalled")

    def test_watch_legacy_single_block_and_send_await_combo(self):
        done_w = self.root / "legacy.done.json"
        done_w.write_text('{"legacy":1}', encoding="utf-8")
        details = {
            "block_id": "block:leg", "session_id": "ses:1", "window_id": None, "window_label": "OC - Leg",
            "block_label": "OC - Leg", "agent_type": "opencode", "managed": True, "cwd": str(self.root),
            "status": "busy", "child_pids": [], "tail_preview": ["ok"],
        }
        with mock.patch.object(controller, "get_block_details", return_value=details), \
                mock.patch.object(controller, "resolve_block_labels", return_value=("ses:1", "OC - Leg", "OC - Leg")), \
                mock.patch.object(controller.time, "sleep"):
            rc, w_out = self._run_ctl("watch", "block:leg", "--done-file", str(done_w), "--json")
        self.assertEqual(rc, 0)
        self.assertTrue(w_out["completed"])
        self.assertEqual(w_out["reason"], "done_file")
        self.assertEqual(w_out["done_payload"], {"legacy": 1})

        # send --await combo (write done_s when prompt is dispatched, simulating subagent execution)
        done_s = self.root / "combo.done.json"
        def dispatch_and_finish(*args, **kwargs):
            done_s.write_text('"combo-ok"', encoding="utf-8")
            return None

        with mock.patch.object(controller, "get_block_details", return_value={**details, "status": "idle"}), \
                mock.patch.object(controller, "send_prompt_to_block", side_effect=dispatch_and_finish), \
                mock.patch.object(controller.time, "sleep"):
            rc_s, s_out = self._run_ctl(
                "send", "block:leg", "--task", "combo", "--done-file", str(done_s), "--await", "--json"
            )
        self.assertEqual(rc_s, 0)
        self.assertTrue(s_out["task_sent"])
        self.assertEqual(s_out["events"][0]["done_payload"], "combo-ok")

    def test_idle_without_done_fires_once_per_snapshot_and_stays_active(self):
        import time as _time
        done_file = self.root / "idle.done.json"
        controller.record_block_event(
            "block:idle1", last_action="spawn", session_id="ses:1", label="Cdx - Idle",
            agent_type="codex", cwd=str(self.root), task_text="Task with done_file", done_file=str(done_file),
        )
        idle_state = {
            "block_id": "block:idle1", "session_id": "ses:1", "agent_type": "codex",
            "status": "idle", "child_pids": [], "tail_preview": ["Question 1?", "› "],
        }
        with mock.patch.object(controller, "get_block_details", return_value=idle_state):
            # First poll seeds last_output_sig and idle_since_ms
            evs1, active1, _ = controller.poll_scope_once("conv-bus-1", idle_timeout=0.05)
            self.assertEqual(evs1, [])
            self.assertEqual(active1, ["block:idle1"])
            _time.sleep(0.08)
            evs2, active2, _ = controller.poll_scope_once("conv-bus-1", idle_timeout=0.05)
            self.assertEqual(len(evs2), 1)
            self.assertEqual(evs2[0]["event"], "idle")
            self.assertEqual(evs2[0]["reason"], "idle_without_done")
            self.assertFalse(evs2[0]["completed"])
            # Non-terminal: block stays active
            self.assertEqual(active2, ["block:idle1"])
            # Same unchanged idle snapshot must not fire again
            _time.sleep(0.08)
            evs3, active3, _ = controller.poll_scope_once("conv-bus-1", idle_timeout=0.05)
            self.assertEqual(evs3, [])
            self.assertEqual(active3, ["block:idle1"])

        # After new output/activity and returning to idle, a fresh idle event may fire once
        busy_state = {**idle_state, "status": "busy", "tail_preview": ["Working again..."]}
        idle_state_2 = {**idle_state, "tail_preview": ["Question 2?", "› "]}
        with mock.patch.object(controller, "get_block_details", return_value=busy_state):
            evs_b, _, _ = controller.poll_scope_once("conv-bus-1", idle_timeout=0.05)
            self.assertEqual(evs_b, [])
        with mock.patch.object(controller, "get_block_details", return_value=idle_state_2):
            evs_i1, _, _ = controller.poll_scope_once("conv-bus-1", idle_timeout=0.05)
            self.assertEqual(evs_i1, [])
            _time.sleep(0.08)
            evs_i2, active_i2, _ = controller.poll_scope_once("conv-bus-1", idle_timeout=0.05)
            self.assertEqual(len(evs_i2), 1)
            self.assertEqual(evs_i2[0]["event"], "idle")
            self.assertEqual(active_i2, ["block:idle1"])

    def test_idle_without_done_disabled_when_idle_timeout_zero(self):
        import time as _time
        done_file = self.root / "idle-off.done.json"
        controller.record_block_event(
            "block:idle0", last_action="spawn", session_id="ses:1", label="Cdx - IdleOff",
            agent_type="codex", cwd=str(self.root), task_text="Task with idle disabled", done_file=str(done_file),
        )
        idle_state = {
            "block_id": "block:idle0", "session_id": "ses:1", "agent_type": "codex",
            "status": "idle", "child_pids": [], "tail_preview": ["› "],
        }
        with mock.patch.object(controller, "get_block_details", return_value=idle_state):
            controller.poll_scope_once("conv-bus-1", idle_timeout=0.0)
            _time.sleep(0.06)
            evs, active, _ = controller.poll_scope_once("conv-bus-1", idle_timeout=0.0)
        self.assertEqual(evs, [])
        self.assertEqual(active, ["block:idle0"])

    def test_error_status_and_unknown_stall_detection(self):
        import time as _time
        done_err = self.root / "err.done.json"
        done_unk = self.root / "unk.done.json"
        controller.record_block_event(
            "block:err", last_action="spawn", session_id="ses:1", label="Cdx - Err",
            agent_type="codex", cwd=str(self.root), task_text="Error task", done_file=str(done_err),
        )
        controller.record_block_event(
            "block:unk", last_action="spawn", session_id="ses:1", label="Cdx - Unk",
            agent_type="codex", cwd=str(self.root), task_text="Unknown task", done_file=str(done_unk),
        )

        def fake_details(bid, **kw):
            if bid == "block:err":
                return {
                    "block_id": "block:err", "session_id": "ses:1", "agent_type": "codex",
                    "status": "error", "child_pids": [], "tail_preview": ["Unable to complete action"],
                }
            return {
                "block_id": "block:unk", "session_id": "ses:1", "agent_type": "codex",
                "status": "unknown", "child_pids": [], "tail_preview": ["ambiguous screen"],
            }

        with mock.patch.object(controller, "get_block_details", side_effect=fake_details):
            # 1st poll: error hits=1 (no event yet), unknown records activity timestamp
            evs1, active1, _ = controller.poll_scope_once("conv-bus-1", stall_timeout=0.05)
            self.assertEqual(evs1, [])
            self.assertEqual(set(active1), {"block:err", "block:unk"})
            _time.sleep(0.08)
            # 2nd poll: error hits=2 -> emits error; unknown silent >= 0.05s -> emits stalled
            evs2, active2, _ = controller.poll_scope_once("conv-bus-1", stall_timeout=0.05)
        by_block = {ev["block_id"]: ev for ev in evs2}
        self.assertEqual(by_block["block:err"]["event"], "error")
        self.assertEqual(by_block["block:err"]["reason"], "error")
        self.assertEqual(by_block["block:unk"]["event"], "stalled")
        self.assertEqual(by_block["block:unk"]["reason"], "stalled")
        self.assertEqual(set(active2), {"block:err", "block:unk"})

    def test_notify_progress_queues_non_terminal_event_without_dedup(self):
        done_file = self.root / "prog.done.json"
        controller.record_block_event(
            "block:prog", last_action="spawn", session_id="ses:1", label="OC - Prog",
            agent_type="opencode", cwd=str(self.root), task_text="Progress task", done_file=str(done_file),
        )
        rc1, out1 = self._run_ctl("notify", "--block", "block:prog", "--event", "progress", "--message", "step-1", "--json")
        rc2, out2 = self._run_ctl("notify", "--block", "block:prog", "--event", "progress", "--message", "step-2", "--json")
        self.assertEqual(rc1, 0)
        self.assertEqual(rc2, 0)
        self.assertEqual(out1["queued_event"]["event"], "progress")
        self.assertEqual(out1["queued_event"]["message"], "step-1")
        self.assertEqual(out2["queued_event"]["event"], "progress")
        self.assertEqual(out2["queued_event"]["message"], "step-2")

        rc_a, res_a = self._run_ctl("await", "--conv", "--json")
        self.assertEqual(rc_a, 0)
        self.assertEqual([ev["message"] for ev in res_a["events"]], ["step-1", "step-2"])
        self.assertEqual(res_a["still_running"], ["block:prog"])

    def test_idle_without_done_and_stall_work_with_persistent_child_pids(self):
        import time as _time
        done_idle = self.root / "pers-idle.done.json"
        done_stall = self.root / "pers-stall.done.json"
        # Simulate wrapper supervisor holding persistent claude + auth-rpc child PIDs
        persistent_pids = [4101, 4102]
        controller.record_block_event(
            "block:pidle", last_action="spawn", session_id="ses:1", label="CC - Idle",
            agent_type="claude-code", cwd=str(self.root), task_text="Clarification task",
            done_file=str(done_idle), baseline_child_pids=persistent_pids,
        )
        controller.record_block_event(
            "block:pstall", last_action="spawn", session_id="ses:1", label="CC - Stall",
            agent_type="claude-code", cwd=str(self.root), task_text="Stuck busy task",
            done_file=str(done_stall), baseline_child_pids=persistent_pids,
        )

        stall_pids = {"current": list(persistent_pids)}
        def fake_details(bid, **kw):
            if bid == "block:pidle":
                return {
                    "block_id": bid, "session_id": "ses:1", "agent_type": "claude-code",
                    "status": "idle", "child_pids": list(persistent_pids),
                    "tail_preview": ["Need clarification before editing", "❯ "],
                }
            return {
                "block_id": bid, "session_id": "ses:1", "agent_type": "claude-code",
                "status": "busy", "child_pids": list(stall_pids["current"]),
                "tail_preview": ["Thinking..."],
            }

        with mock.patch.object(controller, "get_block_details", side_effect=fake_details):
            # Seed signatures and child_pids
            evs1, _, _ = controller.poll_scope_once("conv-bus-1", idle_timeout=0.05, stall_timeout=0.08)
            self.assertEqual(evs1, [])
            # Changing child PID set refreshes stall activity, while idle_without_done still fires
            _time.sleep(0.06)
            stall_pids["current"] = [4101, 4102, 5555]
            evs2, _, _ = controller.poll_scope_once("conv-bus-1", idle_timeout=0.05, stall_timeout=0.08)
            self.assertEqual([ev["block_id"] for ev in evs2], ["block:pidle"])
            self.assertEqual(evs2[0]["event"], "idle")
            self.assertEqual(evs2[0]["reason"], "idle_without_done")
            # Now keep stall child PIDs constant for >= stall_timeout -> stalled fires despite non-empty child_pids
            _time.sleep(0.10)
            evs3, _, _ = controller.poll_scope_once("conv-bus-1", idle_timeout=0.05, stall_timeout=0.08)
            self.assertEqual([ev["block_id"] for ev in evs3], ["block:pstall"])
            self.assertEqual(evs3[0]["event"], "stalled")
            self.assertEqual(evs3[0]["reason"], "stalled")

    def test_idle_debounced_respects_baseline_children_and_falls_back_on_static_extra_children(self):
        import time as _time
        # Block with baseline persistent children [3001, 3002] and no done_file
        controller.record_block_event(
            "block:base", last_action="spawn", session_id="ses:1", label="CC - Base",
            agent_type="claude-code", cwd=str(self.root), task_text="Reply OK",
            baseline_child_pids=[3001, 3002],
        )
        # Block without baseline that has a lingering extra child PID
        controller.record_block_event(
            "block:extra", last_action="spawn", session_id="ses:1", label="CC - Extra",
            agent_type="claude-code", cwd=str(self.root), task_text="Lingering child",
        )

        base_pids = {"current": [3001, 3002, 9999]}  # 9999 is an active tool child
        def fake_details(bid, **kw):
            if bid == "block:base":
                return {
                    "block_id": bid, "session_id": "ses:1", "agent_type": "claude-code",
                    "status": "idle", "child_pids": list(base_pids["current"]),
                    "tail_preview": ["OK", "❯ "],
                }
            return {
                "block_id": bid, "session_id": "ses:1", "agent_type": "claude-code",
                "status": "idle", "child_pids": [7777],
                "tail_preview": ["Done", "❯ "],
            }

        with mock.patch.object(controller, "get_block_details", side_effect=fake_details):
            # Seed poll
            evs1, _, _ = controller.poll_scope_once("conv-bus-1", debounce=0.04, idle_timeout=0.08)
            self.assertEqual(evs1, [])
            # While extra tool PID 9999 is still running, block:base must NOT emit completed after debounce
            _time.sleep(0.05)
            evs2, _, _ = controller.poll_scope_once("conv-bus-1", debounce=0.04, idle_timeout=0.08)
            self.assertEqual(evs2, [])
            # Tool PID 9999 exits leaving only baseline [3001, 3002]; child change resets debounce window once
            base_pids["current"] = [3001, 3002]
            evs3, _, _ = controller.poll_scope_once("conv-bus-1", debounce=0.04, idle_timeout=0.08)
            self.assertEqual(evs3, [])
            # After debounce + idle_timeout: block:base completes; block:extra wakes via idle_with_children
            _time.sleep(0.09)
            evs4, active4, _ = controller.poll_scope_once("conv-bus-1", debounce=0.04, idle_timeout=0.08)

        by_block = {ev["block_id"]: ev for ev in evs4}
        self.assertEqual(by_block["block:base"]["event"], "completed")
        self.assertEqual(by_block["block:base"]["reason"], "idle_debounced")
        self.assertEqual(by_block["block:extra"]["event"], "idle")
        self.assertEqual(by_block["block:extra"]["reason"], "idle_with_children")
        self.assertEqual(active4, ["block:extra"])

    def test_filtered_await_acks_only_delivered_seqs_without_swallowing_other_blocks(self):
        done_a = self.root / "exact-a.done.json"
        done_b = self.root / "exact-b.done.json"
        controller.record_block_event(
            "block:xa", last_action="spawn", session_id="ses:1", label="Cdx - XA",
            agent_type="codex", cwd=str(self.root), task_text="Task XA", done_file=str(done_a),
        )
        controller.record_block_event(
            "block:xb", last_action="spawn", session_id="ses:1", label="Cdx - XB",
            agent_type="codex", cwd=str(self.root), task_text="Task XB", done_file=str(done_b),
        )
        # Interleaved events in the same scope: seq 1 (XA), seq 2 (XB), seq 3 (XA)
        self._run_ctl("notify", "--block", "block:xa", "--event", "progress", "--message", "a1", "--json")
        self._run_ctl("notify", "--block", "block:xb", "--event", "progress", "--message", "b1", "--json")
        self._run_ctl("notify", "--block", "block:xa", "--event", "progress", "--message", "a2", "--json")

        # Waiting only on block:xa delivers seqs [1, 3] and must NOT ack seq 2 (block:xb)
        rc_a, res_a = self._run_ctl("await", "--block", "block:xa", "--json")
        self.assertEqual(rc_a, 0)
        self.assertEqual([ev["seq"] for ev in res_a["events"]], [1, 3])
        self.assertEqual(res_a["ack_seq"], 1)

        # Unacked queue still preserves seq 2 for block:xb
        _, ev_after_a = self._run_ctl("events", "--unacked", "--json")
        self.assertEqual([(ev["seq"], ev["block_id"]) for ev in ev_after_a["events"]], [(2, "block:xb")])

        # Waiting on block:xb delivers seq 2 and advances contiguous ack_seq all the way to 3
        rc_b, res_b = self._run_ctl("await", "--block", "block:xb", "--json")
        self.assertEqual(rc_b, 0)
        self.assertEqual([ev["seq"] for ev in res_b["events"]], [2])
        self.assertEqual(res_b["ack_seq"], 3)

        _, ev_final = self._run_ctl("events", "--unacked", "--json")
        self.assertEqual(ev_final["events"], [])


class WatcherDaemonIntegrationTests(unittest.TestCase):
    def setUp(self):
        self.temp_dir = tempfile.TemporaryDirectory(prefix="rex-daemon-int-")
        self.addCleanup(self.temp_dir.cleanup)
        self.root = Path(self.temp_dir.name)
        self.reg_path = self.root / "state" / "registry.json"
        self.mock_rex = self.root / "bin" / "rex"
        self.mock_rex.parent.mkdir(parents=True, exist_ok=True)
        self.mock_rex.write_text(
            "#!/usr/bin/env python3\n"
            "import json, sys\n"
            "args = sys.argv[1:]\n"
            "if args[:2] == ['block', 'inspect']:\n"
            "    print(json.dumps({'block_id': args[-1], 'session_id': 'ses:mock', 'label': 'Cdx - Daemon', 'cwd': '/tmp', 'process': {'pid': 99999, 'command': 'codex', 'child_pids': [99998]}}))\n"
            "elif args[:2] == ['block', 'call']:\n"
            "    if 'title' in args:\n"
            "        print(json.dumps({'title': 'working'}))\n"
            "    else:\n"
            "        print(json.dumps({'pid': 99999, 'command': 'codex', 'child_pids': [99998]}))\n"
            "elif args[:1] == ['capture']:\n"
            "    print('Working in daemon...')\n"
            "elif args[:2] == ['session', 'inspect']:\n"
            "    print(json.dumps({'session_id': 'ses:mock', 'windows': [{'window_id': 'win:1', 'label': 'Cdx - Daemon', 'blocks': [{'block_id': 'block:d1', 'label': 'Cdx - Daemon'}]}]}))\n"
            "else:\n"
            "    print('{}')\n",
            encoding="utf-8",
        )
        self.mock_rex.chmod(0o755)
        self.base_env = {
            **os.environ,
            "REX_BIN": str(self.mock_rex),
            "REX_SUPERAGENT_REGISTRY": str(self.reg_path),
            "REX_SUPERAGENT_CONVERSATION_ID": "conv-daemon-e2e",
            "HOME": str(self.root),
        }
        self.base_env.pop("REX_SUPERAGENT_NO_DAEMON", None)

    def tearDown(self):
        subprocess.run(
            [sys.executable, str(SCRIPT_PATH), "daemon", "stop", "--conv-id", "conv-daemon-e2e", "--json"],
            env=self.base_env,
            capture_output=True,
            text=True,
        )

    def test_daemon_notify_wakes_await_immediately_and_fires_callback_cmd(self):
        import time as _time
        done_file = self.root / "daemon.done.json"
        cb_log = self.root / "callback.jsonl"
        cb_script = self.root / "on_event.py"
        cb_script.write_text(
            f"#!/usr/bin/env python3\nimport sys\nwith open({str(cb_log)!r}, 'a', encoding='utf-8') as f: f.write(sys.stdin.read())\n",
            encoding="utf-8",
        )
        cb_script.chmod(0o755)

        with mock.patch.dict(os.environ, self.base_env, clear=True):
            controller.record_block_event(
                "block:d1",
                last_action="spawn",
                session_id="ses:mock",
                label="Cdx - Daemon",
                agent_type="codex",
                cwd=str(self.root),
                task_text="Daemon e2e task",
                done_file=str(done_file),
            )

        # Start daemon with long poll interval (30s) so only `notify` can wake `await` quickly!
        start_proc = subprocess.run(
            [
                sys.executable, str(SCRIPT_PATH), "daemon", "start",
                "--conv-id", "conv-daemon-e2e",
                "--interval", "30",
                "--idle-ttl", "1.0",
                "--callback-cmd", f"{sys.executable} {cb_script}",
                "--json",
            ],
            env=self.base_env,
            capture_output=True,
            text=True,
            check=True,
        )
        start_data = json.loads(start_proc.stdout)
        self.assertTrue(start_data["ok"])
        self.assertTrue(start_data["daemon"]["pid"] > 0)

        # Launch blocking `await --conv --json` in a subprocess
        await_proc = subprocess.Popen(
            [sys.executable, str(SCRIPT_PATH), "await", "--conv", "--conv-id", "conv-daemon-e2e", "--timeout", "10", "--json"],
            env=self.base_env,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        _time.sleep(0.25)

        # Write done_file and fire `notify` -> should wake `await` well under 2 seconds!
        t0 = _time.monotonic()
        done_file.write_text('{"result":"fast-callback"}', encoding="utf-8")
        notify_proc = subprocess.run(
            [
                sys.executable, str(SCRIPT_PATH), "notify",
                "--block", "block:d1",
                "--event", "done",
                "--file", str(done_file),
                "--conv-id", "conv-daemon-e2e",
                "--json",
            ],
            env=self.base_env,
            capture_output=True,
            text=True,
            check=True,
        )
        notify_data = json.loads(notify_proc.stdout)
        self.assertTrue(notify_data["delivered_to_daemon"])

        stdout, stderr = await_proc.communicate(timeout=5)
        elapsed = _time.monotonic() - t0
        self.assertEqual(await_proc.returncode, 0, stderr)
        self.assertLess(elapsed, 4.0)
        await_data = json.loads(stdout)
        self.assertEqual(await_data["status"], "events")
        self.assertEqual(await_data["events"][0]["event"], "completed")
        self.assertEqual(await_data["events"][0]["reason"], "notify")
        self.assertEqual(await_data["events"][0]["done_payload"], {"result": "fast-callback"})
        self.assertEqual(await_data["still_running"], [])

        # Verify external callback_cmd received the event JSON
        for _ in range(20):
            if cb_log.exists() and cb_log.stat().st_size > 0:
                break
            _time.sleep(0.05)
        self.assertTrue(cb_log.exists())
        cb_payload = json.loads(cb_log.read_text(encoding="utf-8").strip().splitlines()[-1])
        self.assertEqual(cb_payload["block_id"], "block:d1")
        self.assertEqual(cb_payload["event"], "completed")

        # Verify daemon status and clean stop
        status_proc = subprocess.run(
            [sys.executable, str(SCRIPT_PATH), "daemon", "status", "--conv-id", "conv-daemon-e2e", "--json"],
            env=self.base_env,
            capture_output=True,
            text=True,
            check=True,
        )
        status_data = json.loads(status_proc.stdout)
        self.assertTrue(status_data["running"])
        self.assertEqual(status_data["orchestration"]["unacked_events"], 0)

        stop_proc = subprocess.run(
            [sys.executable, str(SCRIPT_PATH), "daemon", "stop", "--conv-id", "conv-daemon-e2e", "--json"],
            env=self.base_env,
            capture_output=True,
            text=True,
            check=True,
        )
        self.assertTrue(json.loads(stop_proc.stdout)["stopped"])

        # Wait briefly for daemon socket cleanup
        with mock.patch.dict(os.environ, self.base_env, clear=True):
            paths = controller.resolve_watcher_paths("conv-daemon-e2e")
        for _ in range(30):
            if not os.path.exists(paths["socket_path"]):
                break
            _time.sleep(0.05)
        self.assertFalse(os.path.exists(paths["socket_path"]))

    def test_daemon_auto_exits_after_idle_ttl(self):
        import time as _time
        start_proc = subprocess.run(
            [
                sys.executable, str(SCRIPT_PATH), "daemon", "start",
                "--conv-id", "conv-daemon-ttl",
                "--interval", "30",
                "--idle-ttl", "0.4",
                "--json",
            ],
            env=self.base_env,
            capture_output=True,
            text=True,
            check=True,
        )
        start_data = json.loads(start_proc.stdout)
        self.assertTrue(start_data["ok"])
        with mock.patch.dict(os.environ, self.base_env, clear=True):
            paths = controller.resolve_watcher_paths("conv-daemon-ttl")
        self.assertTrue(os.path.exists(paths["socket_path"]))
        for _ in range(40):
            if not os.path.exists(paths["socket_path"]):
                break
            _time.sleep(0.05)
        self.assertFalse(os.path.exists(paths["socket_path"]))
        self.assertFalse(os.path.exists(paths["pid_path"]))

    def test_daemon_notify_progress_and_dynamic_idle_timeout_override(self):
        import time as _time
        done_file = self.root / "daemon-idle.done.json"
        # Use a mock rex that reports codex idle prompt with no child_pids
        idle_rex = self.root / "bin" / "rex-idle"
        idle_rex.write_text(
            "#!/usr/bin/env python3\n"
            "import json, sys\n"
            "args = sys.argv[1:]\n"
            "if args[:2] == ['block', 'inspect']:\n"
            "    print(json.dumps({'block_id': args[-1], 'session_id': 'ses:mock', 'label': 'Cdx - Idle', 'cwd': '/tmp', 'process': {'foreground': {'pid': 99999, 'name': 'codex', 'argv0': 'codex'}, 'last_exit': None}}))\n"
            "elif args[:2] == ['block', 'call']:\n"
            "    if 'title' in args:\n"
            "        print(json.dumps({'title': 'idle'}))\n"
            "    else:\n"
            "        print(json.dumps({'foreground': {'pid': 99999, 'name': 'codex', 'argv0': 'codex'}, 'last_exit': None}))\n"
            "elif args[:1] == ['capture']:\n"
            "    print('Paused at prompt\\n› ')\n"
            "elif args[:2] == ['session', 'inspect']:\n"
            "    print(json.dumps({'session_id': 'ses:mock', 'windows': [{'window_id': 'win:1', 'label': 'Cdx - Idle', 'blocks': [{'block_id': 'block:di1', 'label': 'Cdx - Idle'}]}]}))\n"
            "else:\n"
            "    print('{}')\n",
            encoding="utf-8",
        )
        idle_rex.chmod(0o755)
        env = {**self.base_env, "REX_BIN": str(idle_rex), "REX_SUPERAGENT_CONVERSATION_ID": "conv-daemon-idle"}

        def _stop_idle_daemon():
            subprocess.run(
                [sys.executable, str(SCRIPT_PATH), "daemon", "stop", "--conv-id", "conv-daemon-idle", "--json"],
                env=env, capture_output=True, text=True,
            )
            with mock.patch.dict(os.environ, env, clear=True):
                paths = controller.resolve_watcher_paths("conv-daemon-idle")
            for _ in range(40):
                if not os.path.exists(paths["socket_path"]):
                    break
                _time.sleep(0.05)

        self.addCleanup(_stop_idle_daemon)

        with mock.patch.dict(os.environ, env, clear=True):
            controller.record_block_event(
                "block:di1", last_action="spawn", session_id="ses:mock", label="Cdx - Idle",
                agent_type="codex", cwd=str(self.root), task_text="Daemon idle test", done_file=str(done_file),
            )

        # Start daemon with default 180s idle-timeout and fast poll interval
        subprocess.run(
            [
                sys.executable, str(SCRIPT_PATH), "daemon", "start",
                "--conv-id", "conv-daemon-idle",
                "--interval", "0.2",
                "--idle-timeout", "180",
                "--idle-ttl", "2.0",
                "--json",
            ],
            env=env, capture_output=True, text=True, check=True,
        )

        # 1) notify --event progress wakes await immediately and keeps block active
        await_p = subprocess.Popen(
            [
                sys.executable, str(SCRIPT_PATH), "await", "--conv",
                "--conv-id", "conv-daemon-idle", "--idle-timeout", "180", "--timeout", "10", "--json",
            ],
            env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
        )
        _time.sleep(0.2)
        subprocess.run(
            [
                sys.executable, str(SCRIPT_PATH), "notify",
                "--block", "block:di1", "--event", "progress",
                "--message", "checkpoint-1", "--conv-id", "conv-daemon-idle", "--json",
            ],
            env=env, capture_output=True, text=True, check=True,
        )
        stdout_p, stderr_p = await_p.communicate(timeout=5)
        self.assertEqual(await_p.returncode, 0, stderr_p)
        data_p = json.loads(stdout_p)
        self.assertEqual(data_p["events"][0]["event"], "progress")
        self.assertEqual(data_p["events"][0]["message"], "checkpoint-1")
        self.assertEqual(data_p["still_running"], ["block:di1"])

        # 2) Passing --idle-timeout 0.15 on await dynamically overrides running daemon's 180s threshold
        await_i = subprocess.run(
            [
                sys.executable, str(SCRIPT_PATH), "await", "--conv",
                "--conv-id", "conv-daemon-idle", "--idle-timeout", "0.15", "--timeout", "5", "--json",
            ],
            env=env, capture_output=True, text=True, timeout=6,
        )
        self.assertEqual(await_i.returncode, 0, await_i.stderr)
        data_i = json.loads(await_i.stdout)
        self.assertEqual(data_i["status"], "events")
        self.assertEqual(data_i["events"][0]["event"], "idle")
        self.assertEqual(data_i["events"][0]["reason"], "idle_without_done")
        self.assertEqual(data_i["still_running"], ["block:di1"])

        # 3) Filtered await via daemon uses exact ack_seqs and never swallows another block's interleaved event
        done_file_2 = self.root / "daemon-idle-2.done.json"
        with mock.patch.dict(os.environ, env, clear=True):
            controller.record_block_event(
                "block:di2", last_action="spawn", session_id="ses:mock", label="Cdx - Idle2",
                agent_type="codex", cwd=str(self.root), task_text="Daemon idle test 2", done_file=str(done_file_2),
            )
        for bid, msg in (("block:di1", "m1"), ("block:di2", "m2"), ("block:di1", "m3")):
            subprocess.run(
                [
                    sys.executable, str(SCRIPT_PATH), "notify",
                    "--block", bid, "--event", "progress",
                    "--message", msg, "--conv-id", "conv-daemon-idle", "--json",
                ],
                env=env, capture_output=True, text=True, check=True,
            )
        _time.sleep(0.35)
        await_d1 = subprocess.run(
            [
                sys.executable, str(SCRIPT_PATH), "await", "--block", "block:di1",
                "--conv-id", "conv-daemon-idle", "--idle-timeout", "180", "--timeout", "5", "--json",
            ],
            env=env, capture_output=True, text=True, timeout=6,
        )
        self.assertEqual(await_d1.returncode, 0, await_d1.stderr)
        data_d1 = json.loads(await_d1.stdout)
        d1_progress = [ev for ev in data_d1["events"] if ev["event"] == "progress"]
        self.assertEqual([ev["message"] for ev in d1_progress], ["m1", "m3"])

        await_d2 = subprocess.run(
            [
                sys.executable, str(SCRIPT_PATH), "await", "--block", "block:di2",
                "--conv-id", "conv-daemon-idle", "--idle-timeout", "180", "--timeout", "5", "--json",
            ],
            env=env, capture_output=True, text=True, timeout=6,
        )
        self.assertEqual(await_d2.returncode, 0, await_d2.stderr)
        data_d2 = json.loads(await_d2.stdout)
        d2_progress = [ev for ev in data_d2["events"] if ev["event"] == "progress"]
        self.assertEqual([ev["message"] for ev in d2_progress], ["m2"])
        # Confirm m2's seq sits strictly between m1 and m3 and survived block:di1's auto-ack
        self.assertLess(d1_progress[0]["seq"], d2_progress[0]["seq"])
        self.assertLess(d2_progress[0]["seq"], d1_progress[1]["seq"])

    def test_find_session_and_list_distinguish_missing_session_from_rex_error(self):
        import argparse
        import io
        from contextlib import redirect_stdout

        with mock.patch.object(controller, "run_rex_json", side_effect=RuntimeError("rex socket unavailable")):
            self.assertIsNone(controller.find_session_by_cwd(str(self.root)))
            with self.assertRaisesRegex(RuntimeError, "rex socket unavailable"):
                controller.find_session_by_cwd(str(self.root), raise_on_error=True)

        args = argparse.Namespace(
            session=None,
            cwd=str(self.root),
            agent=None,
            lines=12,
            include_unmanaged=False,
            include_antigravity=False,
            include_self=False,
            json=True,
        )

        # Case 1: Rex reachable, no matching session yet -> exit 0 with auto-create hint
        with mock.patch.object(controller, "get_current_rex_session_id", return_value=None), \
             mock.patch.object(controller, "run_rex_json", return_value={"sessions": []}):
            buf = io.StringIO()
            with redirect_stdout(buf):
                rc = controller.cmd_list(args)
            self.assertEqual(rc, 0)
            data = json.loads(buf.getvalue())
            self.assertIsNone(data["session_id"])
            self.assertEqual(data["session_source"], "none")
            self.assertTrue(data["rex_available"])
            self.assertTrue(data["spawn_will_create_session"])
            self.assertEqual(data["subagents"], [])

        # Case 2: Rex unreachable -> exit 1 with rex_available=false and rex_error
        with mock.patch.object(controller, "get_current_rex_session_id", return_value=None), \
             mock.patch.object(controller, "run_rex_json", side_effect=RuntimeError("rex socket unavailable")):
            buf = io.StringIO()
            with redirect_stdout(buf):
                rc = controller.cmd_list(args)
            self.assertEqual(rc, 1)
            data = json.loads(buf.getvalue())
            self.assertIsNone(data["session_id"])
            self.assertEqual(data["session_source"], "none")
            self.assertFalse(data["rex_available"])
            self.assertIn("rex socket unavailable", data["rex_error"])
            self.assertEqual(data["subagents"], [])

        # Case 3: Text mode with Rex unreachable raises RuntimeError
        text_args = argparse.Namespace(**{**vars(args), "json": False})
        with mock.patch.object(controller, "get_current_rex_session_id", return_value=None), \
             mock.patch.object(controller, "run_rex_json", side_effect=RuntimeError("rex socket unavailable")):
            with self.assertRaisesRegex(RuntimeError, "Failed to query Rex sessions"):
                controller.cmd_list(text_args)

        # Case 4: prefer_cwd_match=False also distinguishes Rex error
        fallback_args = argparse.Namespace(**{**vars(args), "cwd": None})
        with mock.patch.object(controller, "get_current_rex_session_id", return_value=None), \
             mock.patch.object(controller, "run_rex_json", side_effect=RuntimeError("daemon down")):
            buf = io.StringIO()
            with redirect_stdout(buf):
                rc = controller.cmd_list(fallback_args)
            self.assertEqual(rc, 1)
            data = json.loads(buf.getvalue())
            self.assertFalse(data["rex_available"])
            self.assertIn("daemon down", data["rex_error"])


if __name__ == "__main__":
    unittest.main()
