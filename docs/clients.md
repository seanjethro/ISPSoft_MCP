# Connect an MCP client

[Run the quickstart](../README.md#quickstart) first. For local use, choose **one** of the stdio configurations below. You don't need to start an HTTP server.

Replace `C:/dev/ispsoftmcp` with the absolute path to your clone everywhere it appears. Forward slashes work on Windows. On macOS or Linux, use a path such as `/home/lee/ispsoftmcp`. Merge the entry into any existing configuration, keeping other servers intact.

## Codex

Add this block to `~/.codex/config.toml` or your project’s `.codex/config.toml`. [Codex MCP settings](https://developers.openai.com/codex/mcp/)

```toml
[mcp_servers.ispsoft]
command = "node"
args = ["C:/dev/ispsoftmcp/dist/stdio.js"]
cwd = "C:/dev/ispsoftmcp"
```

## Claude Desktop

Open **Settings → Developer → Edit Config**. Merge this into `claude_desktop_config.json`, then quit and reopen the app. [Local MCP server setup](https://modelcontextprotocol.io/docs/develop/connect-local-servers)

```json
{
  "mcpServers": {
    "ispsoft": {
      "command": "node",
      "args": ["C:/dev/ispsoftmcp/dist/stdio.js"],
      "env": {
        "ISPSOFT_WORK_DIR": "C:/dev/ispsoftmcp/workspace",
        "ISPSOFT_OT_SAFETY_DIR": "C:/dev/ispsoftmcp/.ot_safety_state"
      }
    }
  }
}
```

## Cursor

Use the [same JSON as Claude Desktop](#claude-desktop) in `.cursor/mcp.json` for one project or `~/.cursor/mcp.json` for your local user. Reload the server from MCP settings. [Cursor MCP settings](https://cursor.com/docs/context/mcp)

## VS Code

Open the clone as the workspace root. Save this as `.vscode/mcp.json`, then start **ispsoft** from the editor. VS Code expands `${workspaceFolder}` for you. [VS Code MCP configuration](https://code.visualstudio.com/docs/copilot/reference/mcp-configuration)

```json
{
  "servers": {
    "ispsoft": {
      "type": "stdio",
      "command": "node",
      "args": ["${workspaceFolder}/dist/stdio.js"],
      "env": {
        "ISPSOFT_WORK_DIR": "${workspaceFolder}/workspace",
        "ISPSOFT_OT_SAFETY_DIR": "${workspaceFolder}/.ot_safety_state"
      }
    }
  }
}
```

## Streamable HTTP

For a client that connects over HTTP, run `npm start` from the built clone. Leave that terminal open. The default listener is `127.0.0.1:3000`. In VS Code, use this configuration in place of the stdio block.

```json
{
  "servers": {
    "ispsoft": {
      "type": "http",
      "url": "http://127.0.0.1:3000/mcp"
    }
  }
}
```

Keep this setup on a trusted local machine. By default the MCP endpoint accepts requests without a token. To require authentication, set `ISPSOFT_MCP_AUTH_TOKEN` in the server environment and configure your client to send it as a bearer token. Keep credentials out of project files. The [human review API](live-io.md) uses separate credentials.

- Check the running service at [http://127.0.0.1:3000/api/health](http://127.0.0.1:3000/api/health).
- [Download the ES2 report](http://127.0.0.1:3000/api/projects/pdf?path=/workspace/sample_es2.isp) from a local server with default settings.
- For another port, set `PORT` in the server environment and update the client URL.

The local stdio example in the HTTP manifest assumes the client starts in the built clone. Use absolute paths as shown above for desktop clients.

## Check the connection

Ask the client to list projects using `ispsoft://workspace/files` or to call `ispsoft_invoke` with `{"tool":"ispsoft_list_projects","args":{}}`. A new workspace includes `sample_es2.isp` and `sample_as228t.isp`. Try the [reset investigation](../README.md#connect-your-client).

Each setup above maps virtual `/workspace` to the clone’s `workspace/` directory. Stop the server, put a copy of your project there, and restart to load it. The server scans this directory at startup. Keep unrelated files and credentials outside it. Use dedicated directories for separate server instances.

## Troubleshooting

| What you see | What to check |
| --- | --- |
| Client cannot find Node or the script | Check `node --version`, run `npm run build`, and verify the absolute script path. If the app has a different PATH, use the result of `node -p "process.execPath"` for `command`. Escape backslashes in JSON. |
| Only five tools appear | This is the [default gateway](../README.md#why-your-client-sees-five-tools). Set `ISPSOFT_MCP_TOOL_MODE=full` to list the entire catalog. For a smaller list, use `profile` with `ISPSOFT_MCP_TOOLSETS=simulation,verification`. These modes change discovery, not permissions. |
| Sample is missing or differs from the trace | Check `ISPSOFT_WORK_DIR`. Existing sample files are preserved. Run `npm run example` for a fresh, isolated copy. |
| Stdio appears idle | The process waits for JSON-RPC on stdin. Use `npm run example` to test the pipe or `npm run inspect` to launch MCP Inspector. |
| HTTP returns 401 | Check your client’s bearer token. An MCP token cannot authorize human review requests. |

See [tool recipes](../skills/delta-ispsoft-plc/references/tool-recipes.md) for batch calls, QuickJS, and PDF export.
