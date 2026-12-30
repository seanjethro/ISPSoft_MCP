"""CI smoke test. Python 3.11+ supplies TOML and JSON parsers without dependencies."""
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import tomllib

ROOT = Path(__file__).resolve().parents[1]


def check(client, root):
    output = subprocess.check_output(
        ["node", "scripts/client-config.mjs", client], cwd=root, encoding="utf-8"
    )
    if client == "codex":
        server = tomllib.loads(output)["mcp_servers"]["ispsoft"]
    elif client == "vscode":
        server = json.loads(output)["servers"]["ispsoft"]
        assert server["type"] == "stdio"
    else:
        server = json.loads(output)["mcpServers"]["ispsoft"]
    assert Path(server["command"]).is_absolute()
    assert server["args"] == [str(root / "dist" / "stdio.js")]
    assert server["env"]["ISPSOFT_WORK_DIR"] == str(root / "workspace")
    assert server["env"]["ISPSOFT_OT_SAFETY_DIR"] == str(root / ".ot_safety_state")
    assert server["env"]["ISPSOFT_LIVE_PLC_WRITES_ENABLED"] == "false"

    messages = [
        {"id": 1, "method": "initialize", "params": {
            "protocolVersion": "2025-11-25", "capabilities": {},
            "clientInfo": {"name": client + "-config-test", "version": "1"},
        }},
        {"method": "notifications/initialized", "params": {}},
        {"id": 2, "method": "tools/call", "params": {
            "name": "ispsoft_invoke", "arguments": {"tool": "ispsoft_list_projects", "args": {}},
        }},
    ]
    requests = "".join(json.dumps({"jsonrpc": "2.0", **m}) + "\n" for m in messages)
    result = subprocess.run(
        [server["command"], *server["args"]], env={**os.environ, **server["env"]},
        cwd=root.parent, input=requests, stdout=subprocess.PIPE, encoding="utf-8",
        timeout=20, check=True,
    )
    replies = [json.loads(line) for line in result.stdout.splitlines()]
    assert replies[0]["result"]["protocolVersion"] == "2025-11-25"
    listing = json.loads(replies[1]["result"]["content"][0]["text"])
    paths = {project["path"] for project in listing["projects"]}
    assert {"/workspace/sample_es2.isp", "/workspace/sample_as228t.isp"} <= paths
    print(client, "connected over stdio and listed both sample projects")


# Node resolves dependencies from the parent clone. Each launch gets a clean
# directory containing spaces, even when the checkout path has none.
for name in ("codex", "claude", "cursor", "vscode"):
    with tempfile.TemporaryDirectory(prefix="client config ", dir=ROOT) as tmp:
        clone = Path(tmp)
        (clone / "scripts").mkdir()
        shutil.copy(ROOT / "scripts/client-config.mjs", clone / "scripts")
        shutil.copytree(ROOT / "dist", clone / "dist")
        check(name, clone)
