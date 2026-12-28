# ISPSoft MCP for Delta PLCs

[![CI](https://github.com/seanjethro/ispsoftmcp/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/seanjethro/ispsoftmcp/actions/workflows/ci.yml)
[![Node.js 20 or newer](https://img.shields.io/badge/Node.js-20%2B-327a54)](https://nodejs.org/en/download)
[![MIT license](https://img.shields.io/badge/license-MIT-2874a6)](LICENSE)

Inspect a Delta ISPSoft `.isp` project, simulate ladder logic scan by scan, and export a PDF review from your AI assistant. This [Model Context Protocol](https://modelcontextprotocol.io/) server runs locally. **Try it without ISPSoft, a PLC, or an API key.**

[Run the example](#quickstart) · [Connect your client](#connect-your-client) · [Open the sample PDF](examples/sample-es2.pdf) · [Review live write controls](docs/live-io.md)

![On the ES2 simulator, timer T0 sets M10 at scan 50. X2 pulses on scans 52 and 53, but M10 is still on at scan 54.](examples/reset-trace.svg)

The sample passes the basic static check. A deeper audit finds that `Prog0` sets `M10` but never clears it. The input labeled **Reset** (`X2`) never appears in the active logic. You can see the rung on page 4 and both findings on page 7 of the [generated report](examples/sample-es2.pdf).

## Quickstart

With Git and Node.js 20 or newer installed, run these commands in PowerShell, macOS Terminal, or a Linux shell.

```sh
git clone https://github.com/seanjethro/ispsoftmcp.git
cd ispsoftmcp
npm install
npm run build
npm run example
```

The [example client](examples/reset-check.mjs) starts the compiled server over stdio, checks a fresh copy of `sample_es2.isp`, and runs 54 simulated scans. Look for `LATCH_WITHOUT_RESET` and a final `M10` value of `1`.

<details>
<summary>Compare your output with the recorded trace</summary>

```text
HIGH M10 LATCH_WITHOUT_RESET
INFO X2 FLOATING_OR_UNREFERENCED_IO

Scan   X0   T0   X2   M10
  49    1    0    0    0
  50    1    1    0    1
  51    0    0    0    1
  52    0    0    1    1
  53    0    0    1    1
  54    0    0    0    1
```

</details>

Run `npm run example -- report.pdf` to save your own copy. Use a new filename each time. The **FAIL** verdict in the PDF is the expected result for this sample.

## Connect your client

Choose a local setup after building the project. The client starts the server for you.

[Codex](docs/clients.md#codex) · [Claude Desktop](docs/clients.md#claude-desktop) · [Cursor](docs/clients.md#cursor) · [VS Code](docs/clients.md#vs-code) · [Streamable HTTP](docs/clients.md#streamable-http)

**Try this prompt** in a connected client.

> Open `/workspace/sample_es2.isp` and investigate why the reset button doesn't clear M10. Compare the basic check with the deeper audit. In the simulator, use 100 ms scans, hold X0 for 50 scans, release it for one, pulse X2 for two, then release it. Show M10 at each transition and close the session. Leave the project unchanged.

For your own project, put a **copy** in the configured workspace before starting the server. Refer to it as `/workspace/your-file.isp`. Project editing tools can change local files even when live PLC writes are disabled.

## What you can do

| Task | What to ask your assistant |
| --- | --- |
| Review an unfamiliar machine | “List the tasks in `sample_es2.isp`. Trace every read and write of `M10` across ladder and Structured Text.” |
| Prepare a change | “Preview a new reset rung in a copy. Show the proposed diff and wait for review before saving.” |
| Test a sequence | “Run the same inputs against both copies. Report the first scan where their outputs differ.” |
| Document a handover | “Export the ladder diagrams, symbol table, cross-references, Modbus map, and audit as a PDF.” |

The server includes tools for DVP, AS, and AH projects and supports Ladder Diagram, Structured Text, Instruction List, SFC, and FBD. Model and instruction coverage varies. Ask your client to read `ispsoft://models` for the model list.

### Why your client sees five tools

The full catalog has **103 tools**. By default your client loads five gateway tools and can discover the other 98 as needed.

| Gateway tool | Purpose |
| --- | --- |
| `ispsoft_discover_tools` | Find operations and request their input schemas. |
| `ispsoft_invoke` | Call one operation and select the fields to return. |
| `ispsoft_run_batch` | Pass results between steps, as in the [reset example](examples/reset-check.mjs). |
| `ispsoft_execute_code` | Run a sequence of tool calls in a QuickJS sandbox. |
| `ispsoft_read_artifact` | Read a large result in chunks. |

The [loopback demo](scripts/demo.ts) estimates about **96% less initial schema text** than sending the entire uncompressed catalog. This measures tool definitions only. Total conversation cost depends on the client and the work you do.

## Live PLC access

**Live Modbus TCP writes are disabled by default.** The separate `npm run demo` command uses a simulated pump on `127.0.0.1`. It tests rejected writes, a single-use permit, readback, and a watchdog fault.

The offline checker and simulator cannot qualify a program for download to hardware. Verify changes in the vendor tools and follow your site's commissioning process. [Read the limits and write controls](docs/live-io.md) before connecting equipment.

## Resources and contributions

- [Client configuration and troubleshooting](docs/clients.md) · [Tool recipes](skills/delta-ispsoft-plc/references/tool-recipes.md)
- [Agent skill](skills/delta-ispsoft-plc/SKILL.md) · [Agent index](llms.txt) · [Registry manifest](server.json)
- [Contributing and running the checks](CONTRIBUTING.md) · [Report a reproducible issue](https://github.com/seanjethro/ispsoftmcp/issues/new)

If you found this useful, star the repo or [share a small example](CONTRIBUTING.md) that other PLC engineers can reproduce.

Independent community project, unaffiliated with Delta Electronics. [MIT license](LICENSE) · [Third-party notices](THIRD_PARTY_NOTICES.md)
