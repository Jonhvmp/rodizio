"""Used by the isolated Node integration test. No Telegram traffic or paid inference."""

import json
import os
import shlex
from pathlib import Path

from hermes_cli.env_loader import load_hermes_dotenv

load_hermes_dotenv()
from agent.skill_commands import resolve_skill_command_key, build_skill_invocation_message
from agent.bedrock_adapter import _get_bedrock_runtime_client, call_converse
from tools.terminal_tool import terminal_tool

key = resolve_skill_command_key("rodizio", interactive=True)
assert key == "/rodizio"
command = build_skill_invocation_message(key, "Revise os testes do projeto.")
assert "Revise os testes" in command and "rodizio lote -" in command

# Verifies the provider adapter used in Hermes, not just the underlying SDK.
client = _get_bedrock_runtime_client("us-east-1")
assert client.meta.endpoint_url == "https://127.0.0.1:" + os.environ["TEST_PORT"]
assert os.environ["AWS_BEARER_TOKEN_BEDROCK"] == "local-test"
answer = call_converse("us-east-1", "global.amazon.ergo-1.0", [
    {"role": "system", "content": "Teste isolado."},
    {"role": "user", "content": command},
], tools=[{"type": "function", "function": {
    "name": "terminal", "description": "Executar comando", "parameters": {
        "type": "object", "properties": {"command": {"type": "string"}}
    }
}}])
assert answer.choices[0].message.content == "Simulado"
project = os.environ["TEST_PROJECT"]
payload = {"title": "Rodízio pelo Hermes", "project": project, "profile": "principal", "ergo": False,
           "steps": [{"title": "Revisar", "mode": "read", "prefer": "codex", "prompt": "Revise os testes."}]}
cli = shlex.quote(str(Path.home() / ".local/bin/rodizio"))
cmd = "printf '%s' " + shlex.quote(json.dumps(payload)) + " | " + cli + " lote - --sem-painel"
result = json.loads(terminal_tool(cmd, workdir=project, timeout=12))
assert result.get("exit_code") == 0 and "Rascunho" in result["output"], str(result)[:220]
print("Hermes + Rodízio OK")
