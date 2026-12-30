# Connect an MCP client

[Clone and build the server](../README.md#quickstart) once. In that folder, run the command for your client. It prints a local stdio configuration using the absolute paths to Node, the compiled server, the workspace and its safety state. It leaves your settings untouched.

Paste the output into an empty configuration or merge the **ispsoft** entry into the existing server list. Keep other entries. Regenerate the snippet if you move the clone or change Node installations. The client starts the server when you connect.

## Codex

```sh
npm run --silent config -- codex
```

Add the two TOML sections to `~/.codex/config.toml` or the project's `.codex/config.toml`. If you already have an `ispsoft` section, replace it instead of adding a duplicate. Restart Codex and use `/mcp` to check the connection. [Codex MCP settings](https://developers.openai.com/codex/mcp/)

## Claude Desktop

```sh
npm run --silent config -- claude
```

Open **Settings → Developer → Edit Config**. Use the generated JSON in `claude_desktop_config.json`, keeping a single `mcpServers` object. Quit and reopen Claude Desktop. [Local MCP server setup](https://modelcontextprotocol.io/docs/develop/connect-local-servers)

## Cursor

```sh
npm run --silent config -- cursor
```

Use the JSON in `.cursor/mcp.json` for one project or `~/.cursor/mcp.json` for your local user. Reload the server from MCP settings. [Cursor MCP settings](https://cursor.com/docs/context/mcp)

## VS Code

```sh
npm run --silent config -- vscode
```

Use the JSON in `.vscode/mcp.json` in the workspace where you want to use the server. Start **ispsoft** from the editor. This format uses `servers` and an explicit `stdio` type. [VS Code MCP configuration](https://code.visualstudio.com/docs/copilot/reference/mcp-configuration)

## Check the connection

Ask your client to list projects using `ispsoft://workspace/files` or to call `ispsoft_invoke` with `{"tool":"ispsoft_list_projects","args":{}}`. A new workspace includes `sample_es2.isp` and `sample_as228t.isp`. Try the [reset investigation](../README.md#connect-your-client).

Each generated setup maps virtual `/workspace` to the clone’s `workspace/` directory. Stop the server, put a copy of your project there, and restart to load it. Keep unrelated files, credentials and machine-specific client settings out of version control. Use separate directories for concurrent instances. Local project edits can change files even when live PLC writes are disabled.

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

## Troubleshooting

| What you see | What to check |
| --- | --- |
| Client cannot find Node or the script | Check `node --version`, run `npm run build`, and verify the absolute script path. If the app has a different PATH, use the result of `node -p "process.execPath"` for `command`. Escape backslashes in JSON. |
| Only five tools appear | This is the [default gateway](../README.md#why-your-client-sees-five-tools). Set `ISPSOFT_MCP_TOOL_MODE=full` to list the entire catalog. For a smaller list, use `profile` with `ISPSOFT_MCP_TOOLSETS=simulation,verification`. These modes change discovery, not permissions. |
| Sample is missing or differs from the trace | Check `ISPSOFT_WORK_DIR`. Existing sample files are preserved. Run `npm run replay` for a fresh, isolated comparison. |
| Stdio appears idle | The process waits for JSON-RPC on stdin. Use `npm run example` to test the pipe or `npm run inspect` to launch MCP Inspector. |
| HTTP returns 401 | Check your client’s bearer token. An MCP token cannot authorize human review requests. |

See [tool recipes](../skills/delta-ispsoft-plc/references/tool-recipes.md) for batch calls, QuickJS, and PDF export.
