# Contributing to ISPSoft MCP

A useful contribution can be as small as an anonymized rung that behaves differently in ISPSoft and the simulator.

## Report an issue

[Open an issue](https://github.com/seanjethro/ISPSoft_MCP/issues/new) with the following information.

- Include the PLC family and model, ISPSoft version if applicable, Node.js version, operating system, and MCP client or transport.
- Give the shortest prompt or tool call that reproduces the issue. If possible, start from `/workspace/sample_es2.isp` or `/workspace/sample_as228t.isp`.
- For simulation differences, include the scan interval, input sequence, expected result, and observed result. Identify whether the comparison comes from the built-in simulator, vendor tools, or a bench test.

Share only synthetic examples or files cleared for public release. Remove credentials, network addresses, permits, proprietary logic, and plant identifiers. Keep sensitive vulnerability details out of public issues.

## Check a change

Use a clean clone with Node.js 20 or newer and no live controller settings. Run the same checks as [CI](.github/workflows/ci.yml).

```sh
npm install
npm run build
npm run lint
npm test
npm run verify
npm run example
npm run replay
npm run verify:es2
python3 native/test_worker.py
npm run demo
npm pack --dry-run
```

The [verification harness](scripts/verify.ts) exercises the compiled stdio and HTTP servers, tool contracts, and PDF output. It reports when optional Ghostscript rendering is skipped. For PDF changes, render and inspect the affected pages as well. CI also runs `python3 scripts/check-clients.py` with Python 3.11+ to parse the generated TOML and JSON and start each server in isolation.

For native compiler changes, also run the [Windows integration test](docs/native-ispsoft.md) on a disposable project. Keep vendor projects, local screenshots and recovery files private. CI checks the portable guards and the offline regression.

## Send a pull request

Describe the observed problem, include a focused regression test, and list the checks you ran. Keep examples reproducible without a controller. If you change the seeded ES2 project or simulator, compare `npm run example` with the [README trace](examples/reset-trace.svg). Generate a fresh report with `npm run example -- report.pdf` and review the changes before replacing the [sample PDF](examples/sample-es2.pdf).

For tool or configuration changes, keep the [client guide](docs/clients.md), [agent index](llms.txt), [recipes](skills/delta-ispsoft-plc/references/tool-recipes.md), and [registry manifest](server.json) consistent with the implementation.
