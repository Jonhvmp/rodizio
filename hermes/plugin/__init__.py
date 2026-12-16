"""Private Telegram commands for the local Rodízio service. No model or shell."""

import json
import re
from http.client import HTTPConnection
from pathlib import Path


_USAGE = {
    "rstatus": ("Cotas das assinaturas e saldo do Ergo", ""),
    "rfila": ("Listar os lotes do Rodízio", ""),
    "rgastos": ("Ver o orçamento mensal do Ergo", ""),
    "rver": ("Revisar um lote", "ID"),
    "raprovar": ("Aprovar o lote revisado", "ID CÓDIGO"),
    "rdescartar": ("Descartar um rascunho", "ID CÓDIGO"),
    "rajuda": ("Mostrar os comandos do Rodízio", ""),
}
_DENIED = "Comando restrito à conversa privada do dono no Telegram."
_UNAVAILABLE = "Sem confirmação do Rodízio. Consulte /rfila antes de tentar outra vez."
_MAX_BYTES = 1024 * 1024
_SKIP = {"action": "skip", "reason": "Rodízio · comando indisponível neste contexto"}


def _owner(source):
    if (source is None or source.platform.value != "telegram" or source.chat_type != "dm"
            or source.is_bot or getattr(source, "delivered_via_upstream_relay", False)
            or not source.user_id or source.user_id != source.chat_id):
        return None
    path = Path.home() / ".rodizio-fila" / "telegram.json"
    config = json.loads(path.read_text(encoding="utf-8"))
    if source.user_id == config["owner"] and re.fullmatch("[1-9][0-9]{0,18}", source.user_id):
        return config
    return None


async def _guard_inbound(event, gateway, **_):
    # While busy, Hermes may use plugin command text to steer the running
    # model instead of calling its handler. Drop it before that path. This
    # hook precedes gateway authorization, so never execute an action here.
    command = event.get_command()
    if command not in _USAGE and command != "rodizio":
        return None
    try:
        source = event.source
        if source.platform.value != "telegram":
            return None
        if not _owner(source):
            return _SKIP
        message = event.raw_message
        if event.edit_revision or any(getattr(message, key, None) for key in
                                      ("edit_date", "forward_origin", "forward_date", "via_bot")):
            return _SKIP
        # Hermes routes /rodizio as a skill. It can legitimately use the model.
        if command == "rodizio" or not gateway._is_session_running(gateway._session_key_for_source(source)):
            return None
        if gateway._is_user_authorized_for_source(source) and gateway._check_slash_access(source, command) is None:
            await gateway._send_command_ack(
                source, "Hermes ocupado. Repita o comando do Rodízio após a resposta.", command)
    except Exception:
        pass
    return _SKIP


def _literal(text):
    # Hermes turns bare paths and MEDIA directives into attachments. Fenced code
    # protects both. Its image URL extractor also runs *inside* code blocks.
    text = text.replace("```", r"\u0060\u0060\u0060").replace("![", r"!\u005b")
    text = text.replace("[[", r"\u005b[")
    text = re.sub(r"<(?=img\s)", lambda _: r"\u003c", text, flags=re.IGNORECASE)
    # Each confirmation is an independent copy target on a phone.
    text = re.sub(r"\n(?=/r(?:aprovar|descartar) [a-f0-9]{16} [a-f0-9]{8}(?:\n|$))",
                  "\n```\n```\n", text)
    return "```\n" + text + "\n```"


def _call(home, config, command, args):
    port = json.loads((home / "panel.json").read_text(encoding="utf-8"))["port"]
    token = config["token"]
    if type(port) is not int or not 1 <= port <= 65535 or not re.fullmatch("[0-9a-f]{64}", token):
        return _UNAVAILABLE
    body = json.dumps({"command": command, "args": args, "owner": config["owner"]})
    # Fixed loopback, no ambient HTTP proxy, no redirect and no automatic retry.
    conn = HTTPConnection("127.0.0.1", port, timeout=6)
    try:
        conn.request("POST", "/api/telegram", body=body, headers={
            "Content-Type": "application/json", "x-rodizio-telegram": token,
        })
        with conn.getresponse() as response:
            if response.status != 200:
                return _UNAVAILABLE
            data = response.read(_MAX_BYTES + 1)
            if len(data) > _MAX_BYTES:
                return _UNAVAILABLE
            text = json.loads(data)["text"]
            return _literal(text) if isinstance(text, str) and text.strip() else _UNAVAILABLE
    finally:
        conn.close()


def _handler(command, hint):
    def handle(raw_args, *, source=None, platform=None):
        # An uncaught exception in a plugin handler can fall through to the LLM.
        try:
            config = _owner(source) if platform == "telegram" else None
            if not config:
                return _DENIED
            args = " ".join(raw_args.split())
            pattern = r"[a-fA-F0-9]{16}" if hint else ""
            if command in {"raprovar", "rdescartar"}:
                pattern += r" [a-fA-F0-9]{8}"
            if not re.fullmatch(pattern, args):
                return f"Use /{command} {hint}".strip()
            if command == "rajuda":
                return "\n".join(
                    f"/{name} {arg}".strip() + " · " + label
                    for name, (label, arg) in _USAGE.items()
                )
            return _call(Path.home() / ".rodizio-fila", config, command, args.lower())
        except Exception:
            return _UNAVAILABLE

    return handle


def register(ctx):
    ctx.register_hook("pre_gateway_dispatch", _guard_inbound)
    for command, (description, hint) in _USAGE.items():
        ctx.register_command(command, handler=_handler(command, hint),
                             description=description, args_hint=hint)
