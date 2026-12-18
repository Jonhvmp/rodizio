"""The parent test starts this probe in a fresh Hermes home with a fake loopback server."""

import asyncio
from contextlib import nullcontext
from types import SimpleNamespace
import unittest


class DispatchProbe(unittest.IsolatedAsyncioTestCase):
    async def test_telegram(self):
        from gateway.config import GatewayConfig, Platform
        from gateway.platforms.base import BasePlatformAdapter
        from gateway.platforms.event import MessageEvent
        from gateway.run_inbound_hooks import GatewayInboundHooksMixin
        from gateway.session import SessionSource
        from hermes_cli.plugin_command_dispatch import invoke_plugin_command
        from hermes_cli.plugins import get_plugin_command_handler
        from plugins.platforms.telegram.adapter import TelegramAdapter

        class Runner(GatewayInboundHooksMixin):
            config = GatewayConfig()
            adapters = {}
            _draining = False
            _hm_quick_commands = staticmethod(lambda: {})
            _session_env_scope = staticmethod(lambda _: nullcontext())
            _session_key_for_source = staticmethod(lambda _: "local-test")
            _is_session_running = staticmethod(lambda _: False)
            _run_in_executor_with_context = staticmethod(asyncio.to_thread)

        args = "acbdef1234567890 87654321"
        handler = get_plugin_command_handler("raprovar")
        self.assertIsNotNone(handler)
        cli = invoke_plugin_command(handler, args, platform="cli", source=None,
                                    session_key="probe", session_id="probe")
        self.assertIn("restrito", cli)
        runner = Runner()
        for chat_type, user, chat in [("group", "2147483648", "-1"), ("dm", "19", "19"),
                                       ("dm", "2147483648", "2147483648")]:
            source = SessionSource(platform=Platform.TELEGRAM, chat_id=chat,
                                   user_id=user, chat_type=chat_type)
            event = MessageEvent(source=source, text="/raprovar " + args)
            admitted = await runner._hm_pre_gateway_dispatch_hook(event, source)
            skill = MessageEvent(source=source, text="/rodizio@bot_de_teste analisar projeto")
            skill_admitted = await runner._hm_pre_gateway_dispatch_hook(skill, source)
            if chat_type != "dm" or chat != "2147483648":
                self.assertIsNone(admitted)
                self.assertIsNone(skill_admitted)
            else:
                self.assertIs(admitted, event)
                self.assertIs(skill_admitted, skill)
            handled, answer, command = await runner._hm_dispatch_quick_and_plugin_commands(
                event, source, event.get_command())
            self.assertTrue(handled, answer)
            self.assertEqual(command, "raprovar")
            if chat_type != "dm" or chat != "2147483648":
                self.assertIn("restrito", answer)
                continue
            self.assertIn("/raprovar " + args, answer)
            for extract in (BasePlatformAdapter.extract_media, BasePlatformAdapter.extract_images,
                            BasePlatformAdapter.extract_local_files):
                attachments, answer = extract(answer)
                self.assertEqual(attachments, [])
            self.assertTrue(TelegramAdapter.splits_long_messages)
            formatted = TelegramAdapter.format_message(SimpleNamespace(), answer)
            count = lambda s: len(s.encode("utf-16-le")) // 2
            chunks = TelegramAdapter.truncate_message(formatted, 4096, len_fn=count)
            self.assertGreater(len(chunks), 1)
            self.assertTrue(all(count(part) <= 4096 for part in chunks))
            self.assertIn("/raprovar " + args, chunks[-1])
        for channel in (Platform.LOCAL, Platform.SLACK):
            source = SessionSource(platform=channel, chat_id="test")
            event = MessageEvent(source=source, text="/rodizio analisar projeto")
            self.assertIs(await runner._hm_pre_gateway_dispatch_hook(event, source), event)
        print("Hermes Telegram OK")
