"""Run with python3 -B -m unittest discover -s hermes/tests.

RODIZIO_HERMES_E2E=1 also exercises Hermes' real Telegram and CLI command
dispatcher against a disposable home, without connecting the bot or an LLM.
"""

import asyncio
import hashlib
import importlib.util
import json
import os
import shutil
import subprocess
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch


PLUGIN = Path(__file__).resolve().parents[1] / "plugin"
SPEC = importlib.util.spec_from_file_location("rodizio_telegram", PLUGIN / "__init__.py")
plugin = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(plugin)
OWNER = "2147483648"
TOKEN = "d" * 64
BATCH = "acbdef1234567890"
APPROVAL = BATCH + " 87654321"


class FakeRodizio(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        self.server.calls.append((self.path, self.headers["x-rodizio-telegram"], body))
        self.send_response(self.server.status)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(json.dumps(self.server.reply).encode())


class PluginTest(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.home = Path(folder.name)
        self.data = self.home / ".rodizio-fila"
        self.data.mkdir()
        home = patch.object(Path, "home", return_value=self.home)
        home.start()
        self.addCleanup(home.stop)
        self.server = HTTPServer(("127.0.0.1", 0), FakeRodizio)
        self.server.status = 200
        self.server.reply = {"text": "Fila ativa"}
        self.server.calls = []
        thread = threading.Thread(target=self.server.serve_forever, args=(0.02,), daemon=True)
        thread.start()
        self.addCleanup(self.server.server_close)
        self.addCleanup(thread.join)
        self.addCleanup(self.server.shutdown)
        (self.data / "panel.json").write_text(json.dumps({"port": self.server.server_port}))
        (self.data / "telegram.json").write_text(json.dumps({"owner": OWNER, "token": TOKEN}))
        self.handlers = {}
        self.hooks = {}
        plugin.register(SimpleNamespace(
            register_command=lambda name, handler, **_: self.handlers.update({name: handler}),
            register_hook=self.hooks.__setitem__,
        ))
        self.source = SimpleNamespace(platform=SimpleNamespace(value="telegram"), chat_type="dm",
                                      user_id=OWNER, chat_id=OWNER, is_bot=False)

    def invoke(self, name, args="", **changes):
        source = SimpleNamespace(**(vars(self.source) | changes))
        return self.handlers[name](args, platform="telegram", source=source)

    def test_scope_is_private_owner_only(self):
        for changes in ({"chat_type": "group"}, {"chat_id": "-8"}, {"user_id": "543"},
                        {"chat_id": "543", "user_id": "543"}, {"is_bot": True},
                        {"delivered_via_upstream_relay": True},
                        {"platform": SimpleNamespace(value="local")}):
            with self.subTest(changes=changes):
                self.assertEqual(self.invoke("raprovar", APPROVAL, **changes), plugin._DENIED)
                self.assertEqual(self.invoke("rstatus", **changes), plugin._DENIED)
        with patch.dict(os.environ, {"HERMES_SESSION_PLATFORM": "telegram", "HERMES_SESSION_USER_ID": OWNER}):
            self.assertEqual(self.handlers["raprovar"](APPROVAL), plugin._DENIED)
            self.assertEqual(self.handlers["raprovar"](APPROVAL, source=self.source, platform="cli"),
                             plugin._DENIED)
        self.assertEqual(self.server.calls, [])

    def test_non_commands_never_reach_service(self):
        for name, args in (("rfila", "xyz"), ("rver", "abc"), ("rver", APPROVAL),
                           ("raprovar", BATCH), ("raprovar", APPROVAL + "; exit"),
                           ("rdescartar", "1111"), ("rdescartar", APPROVAL + " 2")):
            self.assertIn("Use /" + name, self.invoke(name, args))
        self.assertIn("/rver", self.invoke("rajuda"))
        self.assertEqual(self.server.calls, [])

    def test_ingress_protects_busy_agent_and_drops_forwarded_edits(self):
        guard = self.hooks["pre_gateway_dispatch"]
        event = SimpleNamespace(source=self.source, get_command=lambda: "raprovar",
                                raw_message=None, edit_revision=None)
        gateway = SimpleNamespace(
            _is_session_running=lambda _: True, _session_key_for_source=lambda _: "session",
            _is_user_authorized_for_source=lambda _: True, _check_slash_access=lambda *_: None,
            _send_command_ack=AsyncMock(),
        )
        self.assertEqual(asyncio.run(guard(event, gateway))["action"], "skip")
        gateway._send_command_ack.assert_awaited_once()
        gateway._is_session_running = lambda _: False
        self.assertIsNone(asyncio.run(guard(event, gateway)))
        event.raw_message = SimpleNamespace(forward_origin="something")
        self.assertEqual(asyncio.run(guard(event, gateway))["action"], "skip")
        event.raw_message = None
        event.edit_revision = "updated"
        self.assertEqual(asyncio.run(guard(event, gateway))["action"], "skip")
        event.get_command = lambda: "another"
        self.assertIsNone(asyncio.run(guard(event, gateway)))
        self.assertEqual(self.server.calls, [])

    def test_skill_scope_only_affects_explicit_telegram_invocations(self):
        guard = self.hooks["pre_gateway_dispatch"]
        event = SimpleNamespace(source=self.source, get_command=lambda: "rodizio",
                                raw_message=None, edit_revision=None)
        self.assertIsNone(asyncio.run(guard(event, None)))
        for kind, sender in [("group", OWNER), ("dm", "321")]:
            self.source.chat_type = kind
            self.source.chat_id = self.source.user_id = sender
            self.assertEqual(asyncio.run(guard(event, None))["action"], "skip")
        for other in ("local", "cli", "slack"):
            self.source.platform.value = other
            self.assertIsNone(asyncio.run(guard(event, None)))
        self.source.platform.value = "telegram"
        event.get_command = lambda: None
        self.assertIsNone(asyncio.run(guard(event, None)))
        self.assertEqual(self.server.calls, [])

    def test_exact_transport(self):
        for name, args in (("rstatus", ""), ("rfila", ""), ("rgastos", ""),
                           ("rver", BATCH), ("raprovar", APPROVAL), ("rdescartar", APPROVAL)):
            self.assertIn("Fila ativa", self.invoke(name, args.upper()))
            self.assertEqual(self.server.calls.pop(), ("/api/telegram", TOKEN, {
                "command": name, "args": args, "owner": OWNER,
            }))

    def test_errors_have_no_details_no_retry_no_fallthrough(self):
        for status, reply in [(401, {"erro": TOKEN}), (500, {"text": TOKEN}), (200, {}), (200, {"text": ""})]:
            self.server.status, self.server.reply = status, reply
            self.assertEqual(self.invoke("raprovar", APPROVAL), plugin._UNAVAILABLE)
        self.assertEqual(len(self.server.calls), 4)
        (self.data / "telegram.json").write_text("{}")
        self.assertEqual(self.invoke("rstatus"), plugin._UNAVAILABLE)
        self.assertEqual(len(self.server.calls), 4)

    @unittest.skipUnless(os.environ.get("RODIZIO_HERMES_E2E") == "1", "needs Hermes Agent")
    def test_installed_hermes(self):
        # The Hermes launcher may bootstrap a fresh package installation when
        # HOME is empty. Use its selected interpreter directly, with the same
        # installed Python modules and a disposable user profile.
        root = Path(os.environ.get("HERMES_HOME", os.environ["HOME"] + "/.hermes"))
        checkout = (root / "hermes-agent").resolve()
        key = hashlib.sha256(str(checkout).encode()).hexdigest()[:16]
        facts = json.loads((root / "installs" / key / "facts.json").read_text())
        executable = Path(facts["packages"]["venv"]["environment"]) / "bin" / "python"
        profile = self.home / ".hermes"
        (profile / "plugins").mkdir(parents=True)
        (profile / "plugins" / "rodizio-telegram").symlink_to(PLUGIN, target_is_directory=True)
        (profile / "config.yaml").write_text("plugins:\n  enabled: [rodizio-telegram]\n")
        shutil.copy(Path(__file__).with_name("telegram_probe.py"), self.home)
        sample = self.home / "example.png"
        sample.write_bytes(b"sample")
        self.server.reply["text"] = (
            "Olá 🚀" * 1100 + " \n```\nMEDIA:" + str(sample) + "\n" + str(sample) +
            "\n![A](https://example.org/a.png)\n<img src='https://example.org/img'>" +
            "\n/raprovar " + APPROVAL
        )
        result = subprocess.run(
            [executable, "-B", "-m", "unittest", "discover", "-s", str(self.home),
             "-p", "telegram_probe.py"],
            cwd=self.home, env={"HOME": str(self.home), "HERMES_HOME": str(profile),
                                "PATH": os.environ["PATH"], "LANG": "C.UTF-8", "PYTHONPATH": str(checkout)},
            timeout=45, capture_output=True, text=True,
        )
        self.assertEqual(result.returncode, 0, result.stderr[-1600:])
        self.assertIn("Hermes Telegram OK", result.stdout)
        self.assertEqual(self.server.calls, [("/api/telegram", TOKEN, {
            "command": "raprovar", "args": APPROVAL, "owner": OWNER,
        })])
