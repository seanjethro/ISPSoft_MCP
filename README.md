# ISPSoft MCP for Delta PLCs

[![CI](https://github.com/seanjethro/ISPSoft_MCP/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/seanjethro/ISPSoft_MCP/actions/workflows/ci.yml)
[![Node.js 20 or newer](https://img.shields.io/badge/Node.js-20%2B-327a54)](https://nodejs.org/en/download)
[![MIT license](https://img.shields.io/badge/license-MIT-2874a6)](LICENSE)

Use your AI assistant to inspect Delta ISPSoft `.isp` projects, test ladder logic scan by scan and export engineering PDFs. This local [Model Context Protocol](https://modelcontextprotocol.io/) server includes a Soft-PLC simulator.

[Run the offline replay](#quickstart) · [Connect a client](#connect-your-client) · [Sample PDF](examples/sample-es2.pdf) · [Supported PLCs](#supported-plcs)

## Why doesn’t Reset clear M10?

The ES2 sample passes its basic static check. The deeper audit finds that **no rung reads the Reset input, X2.** Once the timer sets M10, the latch stays on.

<picture>
  <source media="(prefers-reduced-motion: reduce)" srcset="examples/reset-trace.svg">
  <img src="examples/reset-session.gif" alt="Codex finds the missing reset, adds LD X2 and RST M10 to a copy, then compares both simulations. M10 first clears on scan 52 in the copy." width="100%">
</picture>

*Time-compressed excerpts rendered from a real Codex CLI session over MCP.* [Read the transcript](examples/reset-session.md) · [Inspect the tool calls](examples/reset-session.jsonl) · [Static trace](examples/reset-trace.svg)

## Quickstart

Install Git and Node.js 20 or newer. **The replay needs no PLC, ISPSoft installation, AI account or API key.** After setup, run `npm run replay` offline.

```sh
git clone https://github.com/seanjethro/ISPSoft_MCP.git
cd ISPSoft_MCP
npm install
npm run build
npm run replay
```

The [replay client](examples/reset-replay.mjs) validates `LD X2` → `RST M10`, previews the new rung, and writes it to a separate copy. It reads the copy back, checks the original against its backup and compares all 54 scans in two fresh simulator sessions.

| Scan | Event | Original M10 | Copy M10 |
| ---: | --- | :---: | :---: |
| 49 | Timer counting | Off | Off |
| 50 | T0 finishes | On | On |
| 51 | X0 and T0 drop | On | On |
| **52–53** | **X2 pressed** | **On** | **Off** |
| 54 | X2 released | On | Off |

Each scan lasts 100 ms. Reset starts **after T0 drops**. This test leaves simultaneous timer and reset behavior open. The replay closes both sessions and deletes its temporary workspace. It never edits your project directory.

<details>
<summary>Inspect the original fault and save a PDF</summary>

Run `npm run example` to reproduce only the original fault. Use `npm run example -- report.pdf` to save the [seven-page report](examples/sample-es2.pdf) under a new filename. The command refuses to overwrite existing files.

- Page 4 shows the timer and the `SET M10` branch in `Prog0`.
- Page 5 lists the Reset label and counts zero active reads of X2.
- Page 7 explains the expected **FAIL** verdict. The two findings are `LATCH_WITHOUT_RESET` on M10 and `FLOATING_OR_UNREFERENCED_IO` on X2.

</details>

## Connect your client

Run one command from the built clone. Paste the output into your client's configuration. The generator fills in local paths and leaves your settings untouched.

| Client | Print configuration |
| --- | --- |
| [Codex](docs/clients.md#codex) | `npm run --silent config -- codex` |
| [Claude Desktop](docs/clients.md#claude-desktop) | `npm run --silent config -- claude` |
| [Cursor](docs/clients.md#cursor) | `npm run --silent config -- cursor` |
| [VS Code](docs/clients.md#vs-code) | `npm run --silent config -- vscode` |

[Check the connection](docs/clients.md#check-the-connection) or [set up Streamable HTTP](docs/clients.md#streamable-http). Try this prompt in a connected client.

> Why doesn’t Reset clear M10 in `/workspace/sample_es2.isp`? Compare the static check with the formal audit. Show the proposed rung before editing a new copy. Leave the original unchanged. Run the same inputs against both projects, report the first scan where M10 differs, and close both sessions.

For the exact scan sequence and editing instructions, use the [recorded prompt](examples/reset-session.md#prompt). Put only **copies** of your own projects in the configured workspace. The assistant can change local files even with live PLC writes disabled.

## Supported PLCs

| Family | Project inspection, offline checks and simulation | Ladder editing | IL to MPU |
| --- | --- | --- | --- |
| DVP, including ES2 | Supported | Supported | Supported |
| AS, including AS228T | Supported | Limited | Unqualified |
| AH, including AHCPU500 | Supported | Limited | Unqualified |

The [model profiles](src/ispsoft/authoring.ts) define the supported variants. Ask your client to read `ispsoft://models`. Instruction coverage varies. The optional [native Check, Compile and ladder readback](docs/native-ispsoft.md) integration supports a limited ES2 ladder subset on Windows with ISPSoft 3.24. **The offline checks cannot qualify a download to a physical PLC.**

### What counts as a pass?

Run `npm run verify:es2` after building to compare a working reset with a disabled reset and one that requires X2 to be both on and off. The test checks scan results, acceptance failures, coverage, saved reports and protection against external edits. [See the verification limits](docs/live-io.md).

For automated reviews, use `offline_verification_passed` from `ispsoft_autonomous_verify_loop`. Supply acceptance tests for your application. A skipped stage or missed coverage target blocks a pass. All generated handovers require separate field approval.

## What you can do

| Task | What to ask your assistant |
| --- | --- |
| Review an unfamiliar machine | “List the tasks in `sample_es2.isp`. Trace every read and write of `M10` across ladder and Structured Text.” |
| Prepare a change | “Preview a new reset rung in a copy. Show the proposed diff and wait for review before saving.” |
| Test a sequence | “Run the same inputs against both copies. Report the first scan where their outputs differ.” |
| Document a handover | “Export the ladder diagrams, symbol table, cross-references, Modbus map, and audit as a PDF.” |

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

Verify changes in the vendor tools and follow your site's commissioning process. [Read the limits and write controls](docs/live-io.md) before connecting equipment.

## Resources and contributions

- [Client configuration and troubleshooting](docs/clients.md) · [Tool recipes](skills/delta-ispsoft-plc/references/tool-recipes.md)
- [Agent skill](skills/delta-ispsoft-plc/SKILL.md) · [Agent index](llms.txt) · [Registry manifest](server.json)
- [Contributing and running the checks](CONTRIBUTING.md) · [Report a reproducible issue](https://github.com/seanjethro/ISPSoft_MCP/issues/new)

If you found this useful, star the repo or [share a small example](CONTRIBUTING.md) that other PLC engineers can reproduce.

Independent community project, unaffiliated with Delta Electronics. [MIT license](LICENSE) · [Third-party notices](THIRD_PARTY_NOTICES.md)
