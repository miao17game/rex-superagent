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


if __name__ == "__main__":
    unittest.main()
